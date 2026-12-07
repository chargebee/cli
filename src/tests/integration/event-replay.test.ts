/**
 * Isolated CLI tests for `chargebee event replay`. The SDK client is a fake, the
 * local handler is a fetch stub and DNS lookups are stubbed — no network.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { __resetRuntimeState } from "../../lib/api/sdk.js";
import { __setHandlerRequestForTest } from "../../lib/tunnel/forwarder.js";
import type { LocalRequestInit } from "../../lib/tunnel/local-request.js";
import { __setLookupForTest, ReplayErrorCode } from "../../lib/tunnel/replay.js";
import { takeTelemetryError } from "../../lib/telemetry/error.js";
import {
  createEnvPatcher,
  installFakeClient,
  runCli,
  setStderrIsTTY,
  uninstallFakeClient,
  type ClientConstruction,
} from "../../lib/test-support/_helpers.js";

const env = createEnvPatcher();

type Seen = { url: string; headers: Record<string, string>; body: string };

let configDir: string;
let restoreStderrTty: (() => void) | undefined;

const HANDLER_URL = "http://127.0.0.1:3000/webhooks";

/** Stand in for the local handler: record each request and reply with `status`. */
function stubHandler(status: number, headers: Record<string, string> = {}) {
  const seen: Seen[] = [];
  __setHandlerRequestForTest(async (input, init) => {
    const h: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => { h[k] = v; });
    seen.push({ url: String(input), headers: h, body: String(init.body ?? "") });
    return new Response(status === 204 ? null : "handler body", { status, headers });
  });
  return { url: HANDLER_URL, seen };
}

function testSite(): ClientConstruction[] {
  env.set("CHARGEBEE_SITE", "acme-test");
  env.set("CHARGEBEE_API_KEY", "test_xxx");
  const constructions: ClientConstruction[] = [];
  installFakeClient({ constructions });
  return constructions;
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "cb-replay-"));
  env.set("CHARGEBEE_CONFIG_DIR", configDir);
  env.set("CHARGEBEE_SITE", undefined);
  env.set("CHARGEBEE_API_KEY", undefined);
  env.set("CHARGEBEE_HOST", undefined);
  env.set("CHARGEBEE_WEBHOOK_BASIC_AUTH", undefined);
  restoreStderrTty = setStderrIsTTY(false);
  takeTelemetryError();
  __resetRuntimeState();
  __setLookupForTest(async () => [{ address: "127.0.0.1", family: 4 }]);
});

afterEach(() => {
  env.restore();
  restoreStderrTty?.();
  restoreStderrTty = undefined;
  __setHandlerRequestForTest(null);
  __setLookupForTest(null);
  uninstallFakeClient();
  __resetRuntimeState();
  rmSync(configDir, { recursive: true, force: true });
});

describe("chargebee event replay", () => {
  it("POSTs the retrieved event to the local handler and reports its status", async () => {
    testSite();
    const h = stubHandler(200);
    const { stdout, stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url]);
    expect(exitCode).toBe(0);
    expect(h.seen).toHaveLength(1);
    const body = JSON.parse(h.seen[0]!.body);
    expect(body).toMatchObject({ id: "ev_123", event_type: "subscription_created", content: { subscription: { id: "sub_acme-test" } } });
    expect(body).not.toHaveProperty("headers");
    expect(body).not.toHaveProperty("httpStatusCode");
    expect(h.seen[0]!.headers["content-type"]).toBe("application/json");
    expect(h.seen[0]!.headers["x-chargebee-event-type"]).toBe("subscription_created");
    expect(stderr).toBe("");
    expect(stdout).toMatch(
      new RegExp(`^Replaying ev_123 \\(subscription_created\\) to ${h.url}\nev_123 {3}subscription_created → 200 \\(\\d+ ms\\)$`),
    );
    expect(stdout).not.toContain("handler body");
    expect(stdout).not.toContain("sub_acme-test");
  });

  it("sends --basic-auth and -H headers to the handler", async () => {
    testSite();
    const h = stubHandler(200);
    const { exitCode } = await runCli([
      "event", "replay", "ev_123", "--forward-to", h.url, "--basic-auth", "dev:pw", "-H", "X-Tenant: t1",
    ]);
    expect(exitCode).toBe(0);
    expect(h.seen[0]!.headers["authorization"]).toBe(`Basic ${Buffer.from("dev:pw").toString("base64")}`);
    expect(h.seen[0]!.headers["x-tenant"]).toBe("t1");
    expect(h.seen[0]!.headers["user-agent"]).toBe("ChargeBee");
  });

  it("takes credentials out of --forward-to and never prints them", async () => {
    testSite();
    const h = stubHandler(200);
    const { stdout, stderr, exitCode } = await runCli([
      "event", "replay", "ev_123", "--forward-to", "http://dev:s3cret@127.0.0.1:3000/webhooks", "--json",
    ]);
    expect(exitCode).toBe(0);
    expect(h.seen[0]!.url).toBe(HANDLER_URL);
    expect(h.seen[0]!.headers["authorization"]).toBe(`Basic ${Buffer.from("dev:s3cret").toString("base64")}`);
    expect(JSON.parse(stdout).url).toBe(HANDLER_URL);
    expect(`${stdout}\n${stderr}`).not.toContain("s3cret");
  });

  it("refuses an invalid -H before retrieving the event", async () => {
    const constructions = testSite();
    const h = stubHandler(200);
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url, "-H", "X-Token"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('--header must be "Name: value"');
    expect(constructions).toHaveLength(0);
    expect(h.seen).toHaveLength(0);
    expect(takeTelemetryError()).toBe(ReplayErrorCode.INVALID_HEADERS);
  });

  it("accepts a bare port as --forward-to", async () => {
    testSite();
    const h = stubHandler(204);
    const { exitCode } = await runCli(["event", "replay", "ev_123", "-f", "3000"]);
    expect(exitCode).toBe(0);
    expect(h.seen).toHaveLength(1);
    expect(h.seen[0]!.url).toBe("http://localhost:3000");
  });

  it("prints a structured result with --json", async () => {
    testSite();
    const h = stubHandler(201);
    const { stdout, stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url, "--json"]);
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    const result = JSON.parse(stdout);
    expect(result).toEqual({
      event_id: "ev_123",
      event_type: "subscription_created",
      url: h.url,
      status: 201,
      duration_ms: expect.any(Number),
    });
  });

  it("exits 1 when the handler returns an error status", async () => {
    testSite();
    const h = stubHandler(500);
    const { stdout, stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url]);
    expect(exitCode).toBe(1);
    expect(stdout).toMatch(/subscription_created → 500 \(\d+ ms\) \(non-2xx\)/);
    expect(stderr).toContain("Check your server's logs for the error");
    expect(takeTelemetryError()).toBe(ReplayErrorCode.HANDLER_ERROR);
  });

  it("reports an error status as a JSON error with details", async () => {
    testSite();
    const h = stubHandler(422);
    const { stdout, stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url, "--json"]);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    const { error } = JSON.parse(stderr);
    expect(error).toMatchObject({
      code: ReplayErrorCode.HANDLER_ERROR,
      exit_code: 1,
      details: { event_id: "ev_123", event_type: "subscription_created", url: h.url, status: 422 },
    });
  });

  it("explains a 404 as a path that has no route", async () => {
    testSite();
    const h = stubHandler(404);
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url]);
    expect(exitCode).toBe(1);
    expect(stderr).toBe(
      `Your server on 127.0.0.1:3000 is running, but nothing handles /webhooks. Check that the path in --forward-to matches your webhook route.`,
    );
  });

  it("exits 1 on a redirect and does not follow it", async () => {
    testSite();
    const elsewhere = "http://127.0.0.1:4000/elsewhere";
    const h = stubHandler(302, { location: elsewhere });
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url]);
    expect(exitCode).toBe(1);
    expect(h.seen).toHaveLength(1);
    expect(stderr).toContain(`Your handler redirected to ${elsewhere}. Replay doesn't follow redirects`);
  });

  it("exits 7 when the handler can't be reached", async () => {
    testSite();
    const h = stubHandler(200);
    __setHandlerRequestForTest(async () => { throw new TypeError("fetch failed"); });
    const { stdout, stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url, "--json"]);
    expect(exitCode).toBe(7);
    expect(stdout).toBe("");
    const { error } = JSON.parse(stderr);
    expect(error).toMatchObject({ code: ReplayErrorCode.UNREACHABLE, exit_code: 7, details: { event_id: "ev_123", url: h.url } });
    expect(error.message).toContain(`Unable to reach ${h.url}`);
    expect(takeTelemetryError()).toBe(ReplayErrorCode.UNREACHABLE);
  });

  it("sends to a local HTTPS *.localhost target without checking its certificate with --skip-verify", async () => {
    testSite();
    const inits: LocalRequestInit[] = [];
    __setHandlerRequestForTest(async (_input, init) => {
      inits.push(init);
      return new Response(null, { status: 204 });
    });
    // *.localhost always connects to loopback, so DNS isn't consulted.
    let lookups = 0;
    __setLookupForTest(async () => { lookups++; return [{ address: "10.1.2.3", family: 4 }]; });
    const url = "https://dashboard.app.localhost:8443/hook";
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123", "-f", url, "--skip-verify"]);
    expect(exitCode).toBe(0);
    expect(inits[0]).toMatchObject({ skipVerify: true });
    expect(lookups).toBe(0);
    expect(stderr).toBe("Local HTTPS target: certificate not verified (--skip-verify)");
  });

  it("notes that --skip-verify does nothing for an http:// target", async () => {
    testSite();
    const h = stubHandler(200);
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123", "-f", h.url, "--skip-verify"]);
    expect(exitCode).toBe(0);
    expect(stderr).toContain(`--skip-verify has no effect: ${h.url} uses http://.`);
  });

  it("explains an untrusted local certificate and suggests --skip-verify", async () => {
    testSite();
    __setHandlerRequestForTest(async () => {
      throw Object.assign(new TypeError("self signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
    });
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123", "-f", "https://localhost:8443/hook"]);
    expect(exitCode).toBe(7);
    expect(stderr).toContain(
      "The CLI doesn't trust localhost's certificate (self signed certificate). For a local development certificate, run again with --skip-verify.",
    );
  });

  it("refuses a non-loopback target before any API call", async () => {
    const constructions = testSite();
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", "https://api.example.com/hook"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain(
      "Refusing to send to api.example.com: replay only sends to this machine (localhost, *.localhost, 127.0.0.1, ::1). To deliver to a deployed endpoint, use Resend on the event page.",
    );
    expect(constructions).toHaveLength(0);
    expect(takeTelemetryError()).toBe(ReplayErrorCode.TARGET_REFUSED);
  });

  it("refuses an invalid target", async () => {
    testSite();
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", "not a url", "--json"]);
    expect(exitCode).toBe(1);
    expect(JSON.parse(stderr).error).toMatchObject({ code: ReplayErrorCode.INVALID_FORWARD_TO });
    expect(takeTelemetryError()).toBe(ReplayErrorCode.INVALID_FORWARD_TO);
  });

  it("sends to localhost without a DNS check: the request always connects it to loopback", async () => {
    testSite();
    let lookups = 0;
    __setLookupForTest(async () => { lookups++; return [{ address: "203.0.113.7", family: 4 }]; });
    const h = stubHandler(200);
    const { exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", "http://localhost:3000/x"]);
    expect(exitCode).toBe(0);
    expect(lookups).toBe(0);
    expect(h.seen).toHaveLength(1);
  });

  it("refuses a live site without retrieving the event", async () => {
    env.set("CHARGEBEE_SITE", "acme");
    env.set("CHARGEBEE_API_KEY", "live_xxx");
    const constructions: ClientConstruction[] = [];
    installFakeClient({ constructions });
    const h = stubHandler(200);
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url, "--json"]);
    expect(exitCode).toBe(1);
    const { error } = JSON.parse(stderr);
    expect(error.code).toBe(ReplayErrorCode.LIVE_SITE_REFUSED);
    expect(error.message).toContain(`Refusing to replay on live site "acme".`);
    expect(error.message).toContain(`Event replay is only available on test sites`);
    expect(constructions).toHaveLength(0);
    expect(h.seen).toHaveLength(0);
    expect(takeTelemetryError()).toBe(ReplayErrorCode.LIVE_SITE_REFUSED);
  });

  it("reports an unknown event as an API error", async () => {
    testSite();
    const h = stubHandler(200);
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_missing", "--forward-to", h.url, "--json"]);
    expect(exitCode).toBe(5);
    expect(JSON.parse(stderr).error).toMatchObject({ code: "api_error" });
    expect(h.seen).toHaveLength(0);
  });

  it("exits 3 when no site is configured", async () => {
    const h = stubHandler(200);
    const { exitCode } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url, "--json"]);
    expect(exitCode).toBe(3);
    expect(h.seen).toHaveLength(0);
  });

  it("rejects an invalid event id", async () => {
    testSite();
    const h = stubHandler(200);
    const { stderr, exitCode } = await runCli(["event", "replay", "../x", "--forward-to", h.url]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain(`invalid id "../x"`);
    expect(h.seen).toHaveLength(0);
  });

  it("requires --forward-to", async () => {
    testSite();
    const { stderr, exitCode } = await runCli(["event", "replay", "ev_123"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toMatch(/required option .*--forward-to/);
  });

  it("is listed under the event group with examples", async () => {
    const group = await runCli(["event", "--help"]);
    expect(group.stdout).toMatch(/replay \[options\] <event-id> +Send a past event to a local webhook/);
    const help = await runCli(["event", "replay", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("chargebee event replay ev_");
    expect(help.stdout).toContain("--forward-to");
    expect(help.stdout).toContain("test sites only");
  });

  it("honours --use-profile", async () => {
    const constructions: ClientConstruction[] = [];
    installFakeClient({ constructions });
    const h = stubHandler(200);
    const { exitCode, stderr } = await runCli(["event", "replay", "ev_123", "--forward-to", h.url, "--use-profile", "nope"]);
    expect(stderr).not.toContain("--use-profile is only valid");
    expect(exitCode).not.toBe(0);
  });
});
