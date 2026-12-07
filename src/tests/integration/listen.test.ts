/**
 * Isolated CLI tests for `chargebee listen` (auth, live-site, AppSync host table).
 * Success paths use an in-process fake WebSocket + fetch stub — never AppSync.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { __resetRuntimeState, __setClientFactory } from "../../lib/api/sdk.js";
import { writeConfig } from "../../lib/config/store.js";
import { __setAppsyncTableForTest } from "../../lib/config/urls.js";
import { __setExitForTest, __setShutdownDeadlineForTest } from "../../commands/listen.js";
import {
  __setTunnelTimingForTest,
  __setWebSocketForTest,
} from "../../lib/tunnel/appsync.js";
import { __setHandlerRequestForTest } from "../../lib/tunnel/forwarder.js";
import type { LocalRequestInit } from "../../lib/tunnel/local-request.js";
import {
  FakeWebSocket,
  claimsFromSocket,
  handshakeFakeAppSync,
  waitUntil,
} from "../../lib/test-support/fake-websocket.js";
import {
  createEnvPatcher,
  installFakeClient,
  runCli,
  setStderrIsTTY,
  setStdinIsTTY,
  setStdoutIsTTY,
  uninstallFakeClient,
  type ClientConstruction,
} from "../../lib/test-support/_helpers.js";

const env = createEnvPatcher();

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function installTunnelFakes(): void {
  FakeWebSocket.instances = [];
  __setWebSocketForTest(FakeWebSocket);
  __setTunnelTimingForTest({ heartbeatMs: 20, backoffMs: 10, closeFlushMs: 0 });
  __setHandlerRequestForTest(async () => new Response("ok", { status: 200 }));
}

async function runListenUntilQuit(
  args: string[],
  signal: NodeJS.Signals = "SIGINT",
): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  ws: FakeWebSocket;
}> {
  FakeWebSocket.instances = [];
  const argv = args.includes("--forward-to")
    ? args
    : ["--forward-to", "http://localhost:4000/hook", ...args];
  const pending = runCli(["listen", ...argv]);
  const ws = await handshakeFakeAppSync();
  process.emit(signal);
  const { exitCode, stdout, stderr } = await pending;
  return { exitCode, stdout, stderr, ws };
}

/** Write a profile file carrying an arbitrary `region` value straight to disk. */
async function seedProfile(name: string, region: string): Promise<void> {
  mkdirSync(join(configDir, "profiles"), { recursive: true });
  writeFileSync(
    join(configDir, "profiles", `${name}.json`),
    JSON.stringify({ site: "acme-test", api_key: "test_xxx", region }),
  );
}

/** A socket whose `close()` completes only when the test releases it — simulates an unreachable peer. */
class HeldCloseWebSocket extends FakeWebSocket {
  static release: Array<() => void> = [];
  close(): void {
    HeldCloseWebSocket.release.push(() => super.close());
  }
}

let configDir: string;
let restoreStderrTty: (() => void) | undefined;
let restoreStdinTty: (() => void) | undefined;
let restoreStdoutTty: (() => void) | undefined;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "cb-listen-"));
  env.set("CHARGEBEE_CONFIG_DIR", configDir);
  env.set("CHARGEBEE_SITE", undefined);
  env.set("CHARGEBEE_API_KEY", undefined);
  env.set("CHARGEBEE_HOST", undefined);
  env.set("CHARGEBEE_REGION", undefined);
  env.set("CHARGEBEE_WEBHOOK_BASIC_AUTH", undefined);
  restoreStderrTty = setStderrIsTTY(false);
  // No password prompt (`--basic-auth <user>`) may open, even when the suite runs in a terminal.
  restoreStdinTty = setStdinIsTTY(false);
  restoreStdoutTty = setStdoutIsTTY(false);
  __resetRuntimeState();
});

afterEach(() => {
  env.restore();
  restoreStderrTty?.();
  restoreStderrTty = undefined;
  restoreStdinTty?.();
  restoreStdinTty = undefined;
  restoreStdoutTty?.();
  restoreStdoutTty = undefined;
  __setAppsyncTableForTest(null);
  __setWebSocketForTest(null);
  __setTunnelTimingForTest(null);
  __setHandlerRequestForTest(null);
  __setExitForTest(null);
  __setShutdownDeadlineForTest(null);
  uninstallFakeClient();
  __resetRuntimeState();
  rmSync(configDir, { recursive: true, force: true });
});

describe("chargebee listen", () => {
  it("streams JSON forwarding metadata and shutdown without webhook payloads", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });
    let forwards = 0;
    __setHandlerRequestForTest(async () => { forwards++; return new Response("ok", { status: 201 }); });
    const pending = runCli(["listen", "--forward-to", "http://localhost:4000/hook", "--json"]);
    const ws = await handshakeFakeAppSync();
    ws.emit({ type: "data", event: JSON.stringify({ event_type: "customer_created", content: { private_fixture: "do-not-print" } }) });
    await waitUntil(() => forwards === 1);
    process.emit("SIGINT");
    const result = await pending;
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    const records = result.stdout.split("\n").map((line) => JSON.parse(line));
    expect(records.map((record) => record.type)).toEqual(["connecting", "ready", "forward_result", "stopped"]);
    expect(records[2]).toMatchObject({ event_type: "customer_created", http_status: 201 });
    expect(result.stdout).not.toContain("do-not-print");
    expect(result.stdout).not.toContain("test_xxx");
    expect(result.stdout).not.toContain("appsync");
  });

  it("forwards only the event types selected with --events and reports the rest as skipped", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });
    const forwarded: string[] = [];
    __setHandlerRequestForTest(async (_url, init) => {
      forwarded.push(String(new Headers(init?.headers).get("x-chargebee-event-type")));
      return new Response("ok", { status: 200 });
    });
    const pending = runCli([
      "listen", "--forward-to", "http://localhost:4000/hook", "--json",
      "--events", "subscription_created", "--events", "invoice_generated,subscripton_changed",
    ]);
    const ws = await handshakeFakeAppSync();
    ws.emit({
      type: "data",
      event: [
        JSON.stringify({ event_type: "customer_created" }),
        JSON.stringify({ event_type: "subscription_created" }),
        JSON.stringify({ event_type: "invoice_generated" }),
      ],
    });
    await waitUntil(() => forwarded.length === 2);
    process.emit("SIGINT");
    const result = await pending;

    expect(result.exitCode).toBe(0);
    expect(forwarded).toEqual(["subscription_created", "invoice_generated"]);
    const warnings = result.stderr.trim().split("\n").map((line) => JSON.parse(line));
    expect(warnings).toEqual([
      expect.objectContaining({
        type: "warning",
        message: expect.stringContaining('--events: "subscripton_changed" is not a known event type.'),
      }),
    ]);
    const records = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(records.map((record) => record.type)).toEqual([
      "connecting", "ready", "forward_result", "forward_result", "stopped",
    ]);
    expect(records[1]).toMatchObject({
      forward_to: "http://localhost:4000/hook",
      event_types: ["subscription_created", "invoice_generated", "subscripton_changed"],
    });
    expect(records[4]).toMatchObject({ skipped_events: 1 });
  });

  it("forwards to a local HTTPS target without checking its certificate with --skip-verify", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });
    const inits: LocalRequestInit[] = [];
    __setHandlerRequestForTest(async (_url, init) => {
      inits.push(init);
      return new Response(null, { status: 302, headers: { location: "https://example.com/elsewhere" } });
    });
    const pending = runCli([
      "listen", "--forward-to", "https://dashboard.app.localhost/hook", "--skip-verify", "--json",
    ]);
    const ws = await handshakeFakeAppSync();
    ws.emit({ type: "data", event: JSON.stringify({ event_type: "customer_created" }) });
    await waitUntil(() => inits.length === 1);
    process.emit("SIGINT");
    const result = await pending;

    expect(result.exitCode).toBe(0);
    expect(inits[0]).toMatchObject({ skipVerify: true });
    // *.localhost is local: the only warning is the --skip-verify notice, not "non-loopback host".
    expect(result.stderr.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        type: "warning",
        message: "Local HTTPS target: certificate not verified (--skip-verify)",
      }),
    ]);
    const records = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(records[2]).toMatchObject({
      type: "forward_result",
      http_status: 302,
      location: "https://example.com/elsewhere",
    });
  });

  it("checks certificates when --skip-verify is not given, and explains the failure", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });
    const inits: LocalRequestInit[] = [];
    __setHandlerRequestForTest(async (_url, init) => {
      inits.push(init);
      throw Object.assign(new TypeError("unable to verify the first certificate"), {
        code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      });
    });
    const pending = runCli(["listen", "--forward-to", "https://127.0.0.1:443/hook"]);
    const ws = await handshakeFakeAppSync();
    ws.emit({ type: "data", event: JSON.stringify({ event_type: "customer_created" }) });
    await waitUntil(() => inits.length === 1);
    process.emit("SIGINT");
    const result = await pending;

    expect(inits[0]?.skipVerify).toBeUndefined();
    expect(result.stdout).toContain(
      "customer_created → failed: The CLI doesn't trust 127.0.0.1's certificate (unable to verify the first certificate). For a local development certificate, run again with --skip-verify.",
    );
  });

  it.each([
    ["https://dashboard.example.test/hook", "dashboard.example.test"],
    ["https://localhost.example.com/hook", "localhost.example.com"],
  ])("refuses --skip-verify for non-local %s before connecting", async (url, host) => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    installTunnelFakes();
    FakeWebSocket.instances = [];
    const { stderr, stdout, exitCode } = await runCli(["listen", "--forward-to", url, "--skip-verify"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(`--skip-verify only applies to local targets (localhost, *.localhost, 127.x.x.x or ::1); ${host} is not one.`);
    expect(stderr).toContain("NODE_EXTRA_CA_CERTS=/path/to/ca.pem");
    expect(`${stderr}\n${stdout}`).not.toContain("Ready!");
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("notes that --skip-verify does nothing for an http:// target", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });
    const { exitCode, stderr } = await runListenUntilQuit(["--skip-verify"]);
    expect(exitCode).toBe(0);
    expect(stderr).toContain("--skip-verify has no effect: http://localhost:4000/hook uses http://.");
  });

  describe("after Ctrl+C in a terminal", () => {
    /**
     * Run listen with stderr on a terminal, skip one event, then stop with `signal`.
     * `stdout` is runCli's (trimmed) capture; `rawStderr` is every stderr write, untrimmed.
     */
    async function stopWith(signal: NodeJS.Signals, args: string[] = []): Promise<{ stdout: string; rawStderr: string }> {
      env.set("CHARGEBEE_SITE", "acme-test");
      env.set("CHARGEBEE_API_KEY", "test_xxx");
      __setAppsyncTableForTest({
        ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
      });
      installTunnelFakes();
      installFakeClient({ constructions: [] });
      const restoreTty = setStderrIsTTY(true);
      try {
        const pending = runCli(["listen", "--forward-to", "http://localhost:4000/hook", "--events", "customer_created", ...args]);
        // runCli has installed its capturing writer and trims what it returns, so record the raw writes too.
        let rawStderr = "";
        const capture = process.stderr.write;
        process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
          rawStderr += String(chunk);
          return (capture as (...a: unknown[]) => boolean).call(process.stderr, chunk, ...rest);
        }) as typeof process.stderr.write;
        const ws = await handshakeFakeAppSync();
        ws.emit({ type: "data", event: JSON.stringify({ event_type: "customer_deleted" }) });
        process.emit(signal, signal);
        const { exitCode, stdout } = await pending;
        expect(exitCode).toBe(0);
        return { stdout, rawStderr };
      } finally {
        restoreTty();
      }
    }

    it("starts the shutdown output on a fresh line, after the terminal's ^C", async () => {
      const { stdout, rawStderr } = await stopWith("SIGINT");
      expect(rawStderr.endsWith("\x1B[2K\n")).toBe(true);
      expect(stdout.endsWith("> Skipped 1 event not selected by --events")).toBe(true);
    });

    it("adds no newline for SIGTERM, which echoes nothing", async () => {
      const { stdout, rawStderr } = await stopWith("SIGTERM");
      expect(rawStderr.endsWith("\x1B[2K")).toBe(true);
      expect(stdout.endsWith("> Skipped 1 event not selected by --events")).toBe(true);
    });

    it("keeps --json streams to one JSON record per line", async () => {
      const { stdout, rawStderr } = await stopWith("SIGINT", ["--json"]);
      expect(rawStderr).toBe("");
      const records = stdout.split("\n").map((line) => JSON.parse(line));
      expect(records.at(-1)).toMatchObject({ type: "stopped", skipped_events: 1 });
    });
  });

  it("sends Basic auth from --forward-to and -H headers, and never prints the password", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });
    const seen: { url: string; headers: Headers }[] = [];
    __setHandlerRequestForTest(async (url, init) => {
      seen.push({ url, headers: init.headers });
      return new Response("ok", { status: 200 });
    });
    const pending = runCli([
      "listen", "--forward-to", "http://dev:s3cr%40t@localhost:4000/hook", "-H", "X-Tenant: t1", "--json",
    ]);
    const ws = await handshakeFakeAppSync();
    ws.emit({ type: "data", event: JSON.stringify({ event_type: "customer_created" }) });
    await waitUntil(() => seen.length === 1);
    process.emit("SIGINT");
    const result = await pending;

    expect(result.exitCode).toBe(0);
    expect(seen[0]!.url).toBe("http://localhost:4000/hook");
    expect(seen[0]!.headers.get("authorization")).toBe(`Basic ${Buffer.from("dev:s3cr@t").toString("base64")}`);
    expect(seen[0]!.headers.get("x-tenant")).toBe("t1");
    expect(seen[0]!.headers.get("user-agent")).toBe("ChargeBee");
    const records = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
    expect(records.find((r) => r.type === "ready")).toMatchObject({ forward_to: "http://localhost:4000/hook" });
    expect(`${result.stdout}\n${result.stderr}`).not.toContain("s3cr");
  });

  it("sends Basic auth from CHARGEBEE_WEBHOOK_BASIC_AUTH", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    env.set("CHARGEBEE_WEBHOOK_BASIC_AUTH", "dev:pw");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });
    const seen: Headers[] = [];
    __setHandlerRequestForTest(async (_url, init) => {
      seen.push(init.headers);
      return new Response("ok", { status: 200 });
    });
    const pending = runCli(["listen", "--forward-to", "http://localhost:4000/hook", "--json"]);
    const ws = await handshakeFakeAppSync();
    ws.emit({ type: "data", event: JSON.stringify({ event_type: "customer_created" }) });
    await waitUntil(() => seen.length === 1);
    process.emit("SIGINT");
    expect((await pending).exitCode).toBe(0);
    expect(seen[0]!.get("authorization")).toBe(`Basic ${Buffer.from("dev:pw").toString("base64")}`);
  });

  it.each([
    [["-H", "Host: example.com"], "--header can't set Host"],
    [["--basic-auth", "dev"], "there's no terminal to ask for it"],
    [["--basic-auth", "dev:pw", "-H", "Authorization: Bearer t"], "can't be combined"],
  ])("refuses %j before connecting", async (flags, message) => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    installTunnelFakes();
    FakeWebSocket.instances = [];
    const { stderr, stdout, exitCode } = await runCli([
      "listen", "--forward-to", "http://localhost:4000/hook", ...flags,
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(message);
    expect(`${stderr}\n${stdout}`).not.toContain("Ready!");
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("refuses an --events flag that names no event type, before connecting", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    installTunnelFakes();
    FakeWebSocket.instances = [];
    const { stderr, stdout, exitCode } = await runCli([
      "listen", "--forward-to", "http://localhost:4000/hook", "--events", " , ",
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("--events must name at least one event type.");
    expect(`${stderr}\n${stdout}`).not.toContain("Ready!");
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("does not connect when --forward-to is omitted", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    installTunnelFakes();
    FakeWebSocket.instances = [];
    const { stderr, stdout, exitCode } = await runCli(["listen"]);
    expect(exitCode).not.toBe(0);
    expect(`${stderr}\n${stdout}`).toMatch(/required option .*--forward-to/);
    expect(`${stderr}\n${stdout}`).not.toContain("Ready!");
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("is a registered develop command", async () => {
    const { stdout, exitCode } = await runCli(["listen", "--help"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Forward webhook events on your local machine");
    expect(stdout).toContain("--forward-to");
  });

  it("refuses to listen on a live site", async () => {
    env.set("CHARGEBEE_SITE", "acme");
    env.set("CHARGEBEE_API_KEY", "live_xxx");
    const { stderr, stdout, exitCode } = await runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    expect(exitCode).toBe(1);
    expect(`${stderr}\n${stdout}`).toContain("live site");
    expect(`${stderr}\n${stdout}`).not.toContain("Connecting to");
  });

  it("fails closed when the AppSync API is not hardcoded for the host", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({});
    const { stderr, stdout, exitCode } = await runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    expect(exitCode).toBe(1);
    expect(`${stderr}\n${stdout}`).toContain(
      "Webhook tunneling is not available",
    );
    expect(`${stderr}\n${stdout}`).not.toContain("Connecting to");
  });

  it("connects to the AppSync deployment for the active profile's region", async () => {
    await seedProfile("eu-prof", "eu");
    await writeConfig({ domain: "acme-test", activeProfile: "eu-prof" });
    __setAppsyncTableForTest({
      ".chargebee.com": {
        us: { dnsPrefix: "usid", region: "us-east-1" },
        eu: { dnsPrefix: "euid", region: "eu-central-1" },
      },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    const { exitCode, stdout, stderr, ws } = await runListenUntilQuit([]);
    expect(exitCode).toBe(0);
    expect(stderr).toContain("> Initiating webhook tunnel...");
    expect(stdout).not.toContain("Initiating webhook tunnel");
    expect(ws.url).toBe(
      "wss://euid.appsync-realtime-api.eu-central-1.amazonaws.com/event/realtime",
    );
  });

  it("takes no --region flag; the profile is the only source", async () => {
    const { stderr, exitCode } = await runCli([
      "listen",
      "--forward-to",
      "http://localhost:4000/hook",
      "--region",
      "eu",
    ]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("unknown option");
  });

  it("defaults to the us tunnel endpoint", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": {
        us: { dnsPrefix: "usid", region: "us-east-1" },
        eu: { dnsPrefix: "euid", region: "eu-central-1" },
      },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    const { exitCode, ws } = await runListenUntilQuit([]);
    expect(exitCode).toBe(0);
    expect(ws.url).toBe(
      "wss://usid.appsync-realtime-api.us-east-1.amazonaws.com/event/realtime",
    );
  });

  it("takes the region from the profile named by --use-profile", async () => {
    await seedProfile("eu-prof", "eu");
    __setAppsyncTableForTest({
      ".chargebee.com": {
        us: { dnsPrefix: "usid", region: "us-east-1" },
        eu: { dnsPrefix: "euid", region: "eu-central-1" },
      },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    FakeWebSocket.instances = [];
    const pending = runCli([
      "--use-profile",
      "eu-prof",
      "listen",
      "--forward-to",
      "http://localhost:4000/hook",
    ]);
    const ws = await handshakeFakeAppSync();
    process.emit("SIGINT");
    const { exitCode } = await pending;

    expect(exitCode).toBe(0);
    expect(ws.url).toBe(
      "wss://euid.appsync-realtime-api.eu-central-1.amazonaws.com/event/realtime",
    );
  });

  it("honors CHARGEBEE_REGION", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    env.set("CHARGEBEE_REGION", "eu");
    __setAppsyncTableForTest({
      ".chargebee.com": {
        us: { dnsPrefix: "usid", region: "us-east-1" },
        eu: { dnsPrefix: "euid", region: "eu-central-1" },
      },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    const { exitCode, ws } = await runListenUntilQuit([]);
    expect(exitCode).toBe(0);
    expect(ws.url).toBe(
      "wss://euid.appsync-realtime-api.eu-central-1.amazonaws.com/event/realtime",
    );
  });

  it("fails closed, naming the deployed regions, when the site's region has no AppSync", async () => {
    await seedProfile("au-prof", "au");
    await writeConfig({ domain: "acme-test", activeProfile: "au-prof" });
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "usid", region: "us-east-1" } },
    });
    const { stderr, stdout, exitCode } = await runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    expect(exitCode).toBe(1);
    const out = `${stderr}\n${stdout}`;
    expect(out).toContain('"au"');
    expect(out).toContain("Available: us");
    expect(out).toContain("auth add --region");
    expect(out).not.toContain("Connecting to");
  });

  it("rejects an invalid CHARGEBEE_REGION before any API call", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    env.set("CHARGEBEE_REGION", "eu-central-1");
    const constructions: ClientConstruction[] = [];
    installFakeClient({ constructions });
    const { stderr, stdout, exitCode } = await runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    expect(exitCode).toBe(1);
    expect(`${stderr}\n${stdout}`).toContain("Invalid region");
    expect(constructions).toHaveLength(0);
  });

  it("reports an invalid saved region instead of silently using us", async () => {
    await seedProfile("broken", "uk");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "usid", region: "us-east-1" } },
    });
    const { stderr, stdout, exitCode } = await runCli([
      "--use-profile",
      "broken",
      "listen",
      "--forward-to",
      "http://localhost:4000/hook",
    ]);
    expect(exitCode).toBe(1);
    expect(`${stderr}\n${stdout}`).toContain("Invalid region");
  });

  it("fails fast with a clear message when the runtime has no WebSocket global", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    const constructions: ClientConstruction[] = [];
    installFakeClient({ constructions });

    const g = globalThis as { WebSocket?: unknown };
    const savedWebSocket = g.WebSocket;
    delete g.WebSocket;
    try {
      const { stderr, stdout, exitCode } = await runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
      expect(exitCode).toBe(1);
      expect(`${stderr}\n${stdout}`).toContain(
        "chargebee listen requires Node 22+ or the standalone binary",
      );
      expect(`${stderr}\n${stdout}`).not.toContain("WebSocket is not defined");
      expect(`${stderr}\n${stdout}`).not.toContain("Reconnecting");
      // Checked before any API call (no catalog detection) and no socket.
      expect(constructions).toHaveLength(0);
    } finally {
      g.WebSocket = savedWebSocket;
    }
  });

  it("exits when nothing is configured", async () => {
    const { stderr, stdout, exitCode } = await runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    expect(exitCode).toBe(1);
    expect(`${stderr}\n${stdout}`).toContain("Not configured");
  });

  it("surfaces detectCatalog auth errors once endpoints exist", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    __setClientFactory(
      () =>
        ({
          configuration: {
            list: async () => {
              throw { http_status_code: 401, message: "unauthorized" };
            },
          },
        }) as never,
    );

    const { stderr, stdout, exitCode } = await runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("> Initiating webhook tunnel...");
    expect(`${stderr}\n${stdout}`).toContain('Invalid API key for "acme-test"');
  });

  it("prefixes http:// and derives dual-mode from v1+compat", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({
      constructions: [],
      catalogBySite: { "acme-test": { pcv: "v1", schema: "compat" } },
    });

    const { exitCode, stderr, stdout, ws } = await runListenUntilQuit([
      "--forward-to",
      "localhost:4000/hook",
    ]);

    const session = String(claimsFromSocket(ws).session_id);
    expect(session).toMatch(UUID_RE);
    expect(exitCode).toBe(0);
    expect(ws.url).toBe(
      "wss://testapiid.appsync-realtime-api.us-east-2.amazonaws.com/event/realtime",
    );
    expect(ws.parsed().find((m) => m.type === "subscribe")?.channel).toBe(
      `/webhooks/${session}`,
    );
    expect(claimsFromSocket(ws)).toMatchObject({
      site: "acme-test",
      api_key: "test_xxx",
      session_id: session,
      chargebee_response_schema_type: "compat",
      is_dual_mode: true,
    });
    expect(
      ws
        .parsed()
        .some(
          (m) =>
            m.type === "publish" &&
            (m.events as string[])?.[0] === '{"op":"disable"}',
        ),
    ).toBe(true);
    expect(ws.parsed().every((m) => m.type !== "unsubscribe")).toBe(true);
    expect(stdout).toContain(
      "> Ready! Forwarding events to http://localhost:4000/hook",
    );
    expect(`${stderr}\n${stdout}`).not.toContain("Connecting to");
    expect(`${stderr}\n${stdout}`).not.toContain("appsync");
  });

  it("keeps an explicit URL and treats PCV2 as not dual-mode", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({
      constructions: [],
      catalogBySite: { "acme-test": { pcv: "v2", schema: "items" } },
    });

    const httpsRun = await runListenUntilQuit([
      "--forward-to",
      "https://127.0.0.1:9/wh",
    ]);
    expect(httpsRun.exitCode).toBe(0);
    expect(httpsRun.stdout).toContain(
      "> Ready! Forwarding events to https://127.0.0.1:9/wh",
    );
    expect(claimsFromSocket(httpsRun.ws).is_dual_mode).toBe(false);
    expect(claimsFromSocket(httpsRun.ws).chargebee_response_schema_type).toBe(
      "items",
    );

    const defaultRun = await runListenUntilQuit([]);
    expect(defaultRun.exitCode).toBe(0);
    expect(defaultRun.stdout).toContain(
      "> Ready! Forwarding events to http://localhost:4000/hook",
    );
    const defaultSession = String(claimsFromSocket(defaultRun.ws).session_id);
    expect(defaultSession).toMatch(UUID_RE);
    expect(defaultSession).not.toBe(
      String(claimsFromSocket(httpsRun.ws).session_id),
    );

    const portRun = await runListenUntilQuit(["--forward-to", "4001"]);
    expect(portRun.exitCode).toBe(0);
    expect(portRun.stdout).toContain(
      "> Ready! Forwarding events to http://localhost:4001",
    );
  });

  it("rejects a relative --forward-to path before connecting", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    FakeWebSocket.instances = [];
    const { stderr, stdout, exitCode } = await runCli([
      "listen",
      "--forward-to",
      "/webhook",
    ]);
    expect(exitCode).toBe(1);
    expect(`${stderr}\n${stdout}`).toContain("--forward-to");
    expect(`${stderr}\n${stdout}`).not.toContain("Ready!");
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("rejects an invalid --forward-to scheme before connecting", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    FakeWebSocket.instances = [];
    const { stderr, stdout, exitCode } = await runCli([
      "listen",
      "--forward-to",
      "httpfoo:3000",
    ]);
    expect(exitCode).toBe(1);
    expect(`${stderr}\n${stdout}`).toContain("--forward-to");
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it("exits 1 with the reason, without retrying, when the authorizer rejects the session", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    FakeWebSocket.instances = [];
    const pending = runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    await waitUntil(() => (FakeWebSocket.instances[0]?.sent.length ?? 0) > 0);
    const ws = FakeWebSocket.instances[0]!;
    ws.emit({ type: "connection_ack" });
    await waitUntil(() => ws.parsed().some((m) => m.type === "subscribe"));
    ws.emit({
      type: "subscribe_error",
      errors: [{ errorType: "UnauthorizedException", message: "token expired" }],
    });

    const { exitCode, stdout, stderr } = await pending;
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Could not authorize the listen session.");
    expect(stderr).not.toMatch(/AppSync|UnauthorizedException|lambda invocation/i);
    expect(stderr).not.toContain("chargebee auth add");
    expect(stderr).not.toContain("API key was rejected");
    expect(`${stderr}\n${stdout}`).not.toContain("Reconnecting");
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("treats an AppSync authorizer timeout as the same opaque 401", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    FakeWebSocket.instances = [];
    const pending = runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    await waitUntil(() => (FakeWebSocket.instances[0]?.sent.length ?? 0) > 0);
    const ws = FakeWebSocket.instances[0]!;
    ws.emit({
      type: "connection_error",
      errors: [
        {
          errorType: "UnauthorizedException",
          message:
            "You are not authorized to make this call because the lambda invocation timed out.",
          errorCode: 401,
        },
      ],
    });

    const { exitCode, stdout, stderr } = await pending;
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Could not authorize the listen session.");
    expect(stderr).not.toMatch(/AppSync|UnauthorizedException|lambda invocation|authorizer/i);
    expect(stderr).not.toContain("chargebee auth add");
    expect(stderr).not.toContain("API key was rejected");
    expect(`${stderr}\n${stdout}`).not.toContain("Reconnecting");
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("exits 1 with ENABLE_FAILED when onSubscribe cannot register the session", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    FakeWebSocket.instances = [];
    const pending = runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    await waitUntil(() => (FakeWebSocket.instances[0]?.sent.length ?? 0) > 0);
    const ws = FakeWebSocket.instances[0]!;
    ws.emit({ type: "connection_ack" });
    await waitUntil(() => ws.parsed().some((m) => m.type === "subscribe"));
    ws.emit({
      type: "subscribe_error",
      errors: [{ message: "ENABLE_FAILED:401" }],
    });

    const { exitCode, stdout, stderr } = await pending;
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Could not register the listen session with Chargebee (HTTP 401).");
    expect(stderr).not.toMatch(/AppSync|ENABLE_FAILED/i);
    expect(stderr).not.toContain("chargebee auth add");
    expect(`${stderr}\n${stdout}`).not.toContain("Reconnecting");
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("warns once on stderr when --forward-to targets a non-loopback host", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    const { stderr, stdout } = await runListenUntilQuit([
      "--forward-to",
      "https://example.com/hook",
    ]);
    expect(stdout).toContain(
      "> Ready! Forwarding events to https://example.com/hook",
    );
    expect(stderr).toContain("non-loopback host (example.com)");
    expect(stderr.match(/non-loopback host/g) ?? []).toHaveLength(1);
  });

  it("publishes disable and quits cleanly on SIGHUP", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    const { exitCode, ws } = await runListenUntilQuit([], "SIGHUP");
    expect(exitCode).toBe(0);
    expect(
      ws
        .parsed()
        .some(
          (m) =>
            m.type === "publish" &&
            (m.events as string[])?.[0] === '{"op":"disable"}',
        ),
    ).toBe(true);
  });

  it("forces an exit after the shutdown deadline when the peer never closes", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    HeldCloseWebSocket.release = [];
    __setWebSocketForTest(HeldCloseWebSocket);
    installFakeClient({ constructions: [] });

    const exitCalls: number[] = [];
    __setExitForTest((code) => exitCalls.push(code));
    __setShutdownDeadlineForTest(10);

    FakeWebSocket.instances = [];
    const pending = runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    await handshakeFakeAppSync();
    process.emit("SIGINT");
    await waitUntil(() => exitCalls.length > 0);
    expect(exitCalls).toEqual([1]);

    for (const complete of HeldCloseWebSocket.release) complete();
    const { exitCode } = await pending;
    expect(exitCode).toBe(0);
    expect(exitCalls).toEqual([1]);
  });

  it.each([false, true])("a second SIGINT during shutdown exits immediately (json: %s)", async (json) => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    installFakeClient({ constructions: [] });

    const exitCalls: number[] = [];
    __setExitForTest((code) => exitCalls.push(code));

    FakeWebSocket.instances = [];
    const pending = runCli(["listen", "--forward-to", "http://localhost:4000/hook", ...(json ? ["--json"] : [])]);
    await handshakeFakeAppSync();
    process.emit("SIGINT");
    process.emit("SIGINT");
    const result = await pending;
    if (json) {
      expect(JSON.parse(result.stderr).error).toMatchObject({ code: "shutdown_failed", exit_code: 130 });
      expect(result.stdout).not.toContain("stopped");
    }

    expect(exitCalls).toEqual([130]);
  });

  it("shutdown deadline uses the default process.exit wrapper", async () => {
    env.set("CHARGEBEE_SITE", "acme-test");
    env.set("CHARGEBEE_API_KEY", "test_xxx");
    __setAppsyncTableForTest({
      ".chargebee.com": { us: { dnsPrefix: "testapiid", region: "us-east-2" } },
    });
    installTunnelFakes();
    HeldCloseWebSocket.release = [];
    __setWebSocketForTest(HeldCloseWebSocket);
    installFakeClient({ constructions: [] });

    __setShutdownDeadlineForTest(10);

    FakeWebSocket.instances = [];
    const pending = runCli(["listen", "--forward-to", "http://localhost:4000/hook"]);
    await handshakeFakeAppSync();
    process.emit("SIGINT");
    await Bun.sleep(40);
    for (const complete of HeldCloseWebSocket.release) complete();
    const { exitCode } = await pending;
    expect(exitCode).toBe(0);
  });
});
