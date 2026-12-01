import { afterEach, describe, expect, test } from "bun:test";

import {
  __setLookupForTest,
  checkLoopbackResolution,
  describeHandlerStatus,
  isLoopbackAddress,
  ReplayErrorCode,
  resolveReplayTarget,
  sendReplay,
} from "../../../../lib/tunnel/replay.js";

type Seen = { method: string; headers: Record<string, string>; body: string };

/** Start a local handler on an ephemeral loopback port; never leaves the machine. */
function startHandler(respond: (req: Request) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => { headers[k] = v; });
      seen.push({ method: req.method, headers, body: await req.text() });
      return respond(req);
    },
  });
  return { url: `http://127.0.0.1:${server.port}/webhooks`, seen, server };
}

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  __setLookupForTest(null);
  for (const s of servers.splice(0)) s.stop(true);
});

describe("ReplayErrorCode", () => {
  // The values are a public contract (`--json` error.code, telemetry). Everything
  // else imports the constants; this is the one place the wire strings are pinned,
  // so changing one has to be deliberate.
  test("keeps its published values", () => {
    expect(ReplayErrorCode).toEqual({
      INVALID_FORWARD_TO: "replay_invalid_forward_to",
      TARGET_REFUSED: "replay_target_refused",
      LIVE_SITE_REFUSED: "replay_live_site_refused",
      HANDLER_ERROR: "replay_handler_error",
      UNREACHABLE: "replay_unreachable",
    });
  });
});

describe("resolveReplayTarget", () => {
  test("accepts loopback URLs and shorthands", () => {
    expect(resolveReplayTarget("http://localhost:3000/webhooks")).toEqual({ url: "http://localhost:3000/webhooks" });
    expect(resolveReplayTarget("3000")).toEqual({ url: "http://localhost:3000" });
    expect(resolveReplayTarget("127.0.0.2:8080/hook")).toEqual({ url: "http://127.0.0.2:8080/hook" });
    expect(resolveReplayTarget("https://[::1]:8443/x")).toEqual({ url: "https://[::1]:8443/x" });
  });

  test("passes through malformed-target errors", () => {
    const result = resolveReplayTarget("not a url");
    expect(result).toMatchObject({ code: ReplayErrorCode.INVALID_FORWARD_TO });
    expect("error" in result && result.error).toContain("is not a valid URL");
  });

  test.each([
    ["https://api.example.com/hook", "api.example.com"],
    ["http://192.168.1.10:3000/hook", "192.168.1.10"],
    ["http://10.0.0.5/hook", "10.0.0.5"],
    ["http://host.docker.internal:3000/hook", "host.docker.internal"],
    ["http://[::ffff:7f00:1]:3000/hook", "::ffff:7f00:1"],
  ])("refuses non-loopback target %s", (raw, host) => {
    const result = resolveReplayTarget(raw);
    expect("error" in result).toBe(true);
    if (!("error" in result)) return;
    expect(result.error).toContain(`Refusing to send to ${host}`);
    expect(result.code).toBe(ReplayErrorCode.TARGET_REFUSED);
    expect(result.error).toContain("replay only sends to this machine (localhost, 127.0.0.1, ::1)");
    expect(result.error).toContain("use Resend on the event page");
  });
});

describe("isLoopbackAddress", () => {
  test.each(["127.0.0.1", "127.255.0.9", "::1", "::ffff:127.0.0.1", "0:0:0:0:0:0:0:1"])("%s is loopback", (a) => {
    expect(isLoopbackAddress(a)).toBe(true);
  });
  test.each(["10.0.0.1", "192.168.0.1", "::", "fe80::1", "::ffff:10.0.0.1", "128.0.0.1", "localhost"])("%s is not", (a) => {
    expect(isLoopbackAddress(a)).toBe(false);
  });
});

describe("checkLoopbackResolution", () => {
  test("IP literals are checked without a lookup", async () => {
    let lookups = 0;
    __setLookupForTest(async () => { lookups++; return []; });
    expect(await checkLoopbackResolution("http://127.0.0.1:3000/x")).toBeUndefined();
    expect(await checkLoopbackResolution("http://[::1]:3000/x")).toBeUndefined();
    expect(lookups).toBe(0);
  });

  test("localhost must resolve only to loopback addresses", async () => {
    __setLookupForTest(async () => [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
    expect(await checkLoopbackResolution("http://localhost:3000/x")).toBeUndefined();
  });

  test("refuses localhost when any address is not loopback", async () => {
    __setLookupForTest(async () => [{ address: "127.0.0.1", family: 4 }, { address: "10.1.2.3", family: 4 }]);
    const error = await checkLoopbackResolution("http://localhost:3000/x");
    expect(error).toContain("Refusing to send to localhost: it resolves to 10.1.2.3, not this machine.");
  });

  test("refuses when the lookup returns nothing or fails", async () => {
    __setLookupForTest(async () => []);
    expect(await checkLoopbackResolution("http://localhost/x")).toContain("Could not resolve localhost");
    __setLookupForTest(async () => { throw new Error("ENOTFOUND"); });
    expect(await checkLoopbackResolution("http://localhost/x")).toContain("Could not resolve localhost: ENOTFOUND");
  });

  test("uses the system resolver by default", async () => {
    expect(await checkLoopbackResolution("http://localhost:3000/x")).toBeUndefined();
  });
});

describe("sendReplay", () => {
  const event = { id: "ev_1", event_type: "subscription_created", content: { subscription: { id: "sub_1" } } };

  test("POSTs the event as JSON with the event-type header", async () => {
    const h = startHandler(() => new Response("ok", { status: 200 }));
    servers.push(h.server);
    const response = await sendReplay(h.url, event);
    expect(response).toEqual({ status: 200, durationMs: expect.any(Number) });
    expect(h.seen).toHaveLength(1);
    expect(h.seen[0]!.method).toBe("POST");
    expect(h.seen[0]!.headers["content-type"]).toBe("application/json");
    expect(h.seen[0]!.headers["x-chargebee-event-type"]).toBe("subscription_created");
    expect(JSON.parse(h.seen[0]!.body)).toEqual(event);
  });

  test("omits the event-type header when the type is not a valid slug", async () => {
    const h = startHandler(() => new Response(null, { status: 204 }));
    servers.push(h.server);
    await sendReplay(h.url, { id: "ev_2", event_type: "Bad\nType" });
    await sendReplay(h.url, { id: "ev_3" });
    expect(h.seen.map((s) => "x-chargebee-event-type" in s.headers)).toEqual([false, false]);
  });

  test("reports error statuses as responses", async () => {
    const h = startHandler(() => new Response("boom", { status: 500 }));
    servers.push(h.server);
    expect(await sendReplay(h.url, event)).toMatchObject({ status: 500 });
  });

  test("does not follow redirects", async () => {
    let remoteHits = 0;
    const remote = startHandler(() => { remoteHits++; return new Response("stolen"); });
    servers.push(remote.server);
    const h = startHandler(() => new Response(null, { status: 307, headers: { location: remote.url } }));
    servers.push(h.server);
    expect(await sendReplay(h.url, event)).toMatchObject({ status: 307, location: remote.url });
    expect(remoteHits).toBe(0);
  });

  test("reports an unreachable handler", async () => {
    const h = startHandler(() => new Response("ok"));
    h.server.stop(true);
    await expect(sendReplay(h.url, event)).rejects.toThrow(
      `Unable to reach ${h.url}. Ensure your local server is running.`,
    );
  });

  test("reports a handler that does not answer in time", async () => {
    const h = startHandler(() => new Promise<Response>(() => {}));
    servers.push(h.server);
    await expect(sendReplay(h.url, event, { timeoutMs: 50 })).rejects.toThrow(
      `${h.url} did not respond within 0.05s.`,
    );
  });
});

describe("describeHandlerStatus", () => {
  const url = "http://localhost:6000/event-replay";

  test.each([
    [404, "Your server on localhost:6000 is running, but nothing handles /event-replay. Check that the path in --forward-to matches your webhook route."],
    [401, "Replay sends no credentials"],
    [403, "Replay sends no credentials"],
    [405, "Your handler doesn't accept POST on /event-replay."],
    [413, "larger than your server's request-body limit"],
    [422, "Your handler rejected the event. Check your server's logs"],
    [500, "Your handler failed while processing the event."],
    [503, "Your handler failed while processing the event."],
  ])("%d explains the next step without repeating the status line", (status, hint) => {
    const message = describeHandlerStatus(url, status);
    expect(message).toContain(hint);
    expect(message).not.toContain("returned");
    expect(message).not.toContain("\n");
  });

  test("redirects name the target, or note it is missing", () => {
    expect(describeHandlerStatus(url, 307, "http://localhost:6000/new")).toBe(
      "Your handler redirected to http://localhost:6000/new. Replay doesn't follow redirects; put the final URL in --forward-to.",
    );
    expect(describeHandlerStatus(url, 302)).toContain("gave no Location");
  });

  test("an unusual status falls back to naming it", () => {
    expect(describeHandlerStatus(url, 199)).toBe("Your handler returned 199.");
    expect(describeHandlerStatus(url, 600)).toBe("Your handler returned 600.");
  });
});
