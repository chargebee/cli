import { afterEach, describe, expect, test } from "bun:test";

import { __setHandlerRequestForTest } from "../../../../lib/tunnel/forwarder.js";
import type { LocalRequestInit } from "../../../../lib/tunnel/local-request.js";
import {
  __setLookupForTest,
  checkLoopbackResolution,
  describeHandlerStatus,
  isLoopbackAddress,
  ReplayErrorCode,
  resolveReplayTarget,
  sendReplay,
} from "../../../../lib/tunnel/replay.js";

type Seen = { url: string; init: LocalRequestInit; headers: Record<string, string>; body: string };

const url = "http://127.0.0.1:3000/webhooks";

/** Stand in for the local handler: record each request and answer with `respond`. */
function stubHandler(respond: (init: LocalRequestInit) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  __setHandlerRequestForTest(async (input, init) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => { headers[k] = v; });
    seen.push({ url: String(input), init, headers, body: String(init.body ?? "") });
    return respond(init);
  });
  return seen;
}

afterEach(() => {
  __setLookupForTest(null);
  __setHandlerRequestForTest(null);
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
      INVALID_HEADERS: "replay_invalid_headers",
    });
  });
});

describe("resolveReplayTarget", () => {
  test("accepts loopback URLs and shorthands", () => {
    expect(resolveReplayTarget("http://localhost:3000/webhooks")).toEqual({ url: "http://localhost:3000/webhooks" });
    expect(resolveReplayTarget("3000")).toEqual({ url: "http://localhost:3000" });
    expect(resolveReplayTarget("127.0.0.2:8080/hook")).toEqual({ url: "http://127.0.0.2:8080/hook" });
    expect(resolveReplayTarget("https://[::1]:8443/x")).toEqual({ url: "https://[::1]:8443/x" });
    expect(resolveReplayTarget("https://app.localhost:8443/x")).toEqual({ url: "https://app.localhost:8443/x" });
  });

  test("takes credentials out of the URL and keeps them for the request", () => {
    expect(resolveReplayTarget("http://dev:p%40ss@localhost:3000/webhooks")).toEqual({
      url: "http://localhost:3000/webhooks",
      credentials: { username: "dev", password: "p@ss" },
    });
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
    ["https://localhost.example.com/hook", "localhost.example.com"],
    ["https://app.test/hook", "app.test"],
  ])("refuses non-loopback target %s", (raw, host) => {
    const result = resolveReplayTarget(raw);
    expect("error" in result).toBe(true);
    if (!("error" in result)) return;
    expect(result.error).toContain(`Refusing to send to ${host}`);
    expect(result.code).toBe(ReplayErrorCode.TARGET_REFUSED);
    expect(result.error).toContain("replay only sends to this machine (localhost, *.localhost, 127.0.0.1, ::1)");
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

  test("localhost and *.localhost need no lookup: the request always connects them to loopback", async () => {
    let lookups = 0;
    __setLookupForTest(async () => { lookups++; return [{ address: "10.1.2.3", family: 4 }]; });
    expect(await checkLoopbackResolution("http://localhost:3000/x")).toBeUndefined();
    expect(await checkLoopbackResolution("http://LOCALHOST:3000/x")).toBeUndefined();
    expect(await checkLoopbackResolution("https://app.localhost:8443/x")).toBeUndefined();
    expect(lookups).toBe(0);
  });

  test("any other name must resolve only to loopback addresses", async () => {
    __setLookupForTest(async () => [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }]);
    expect(await checkLoopbackResolution("http://devbox:3000/x")).toBeUndefined();
    __setLookupForTest(async () => [{ address: "127.0.0.1", family: 4 }, { address: "10.1.2.3", family: 4 }]);
    expect(await checkLoopbackResolution("http://devbox:3000/x")).toContain(
      "Refusing to send to devbox: it resolves to 10.1.2.3, not this machine.",
    );
  });

  test("refuses when the lookup returns nothing or fails", async () => {
    __setLookupForTest(async () => []);
    expect(await checkLoopbackResolution("http://devbox/x")).toContain("Could not resolve devbox");
    __setLookupForTest(async () => { throw new Error("ENOTFOUND"); });
    expect(await checkLoopbackResolution("http://devbox/x")).toContain("Could not resolve devbox: ENOTFOUND");
  });
});

describe("sendReplay", () => {
  const event = { id: "ev_1", event_type: "subscription_created", content: { subscription: { id: "sub_1" } } };

  test("POSTs the event as JSON with the event-type header", async () => {
    const seen = stubHandler(() => new Response("ok", { status: 200 }));
    const response = await sendReplay(url, event);
    expect(response).toEqual({ status: 200, durationMs: expect.any(Number) });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(url);
    expect(seen[0]!.init.method).toBe("POST");
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
    expect(seen[0]!.headers["x-chargebee-event-type"]).toBe("subscription_created");
    expect(JSON.parse(seen[0]!.body)).toEqual(event);
  });

  test("sends the delivery User-Agent, then Basic auth and -H headers", async () => {
    const seen = stubHandler(() => new Response("ok", { status: 200 }));
    await sendReplay(url, event, { headers: new Headers({ Authorization: "Basic ZGV2OnB3", "X-Tenant": "t1" }) });
    expect(seen[0]!.headers["user-agent"]).toBe("ChargeBee");
    expect(seen[0]!.headers["authorization"]).toBe("Basic ZGV2OnB3");
    expect(seen[0]!.headers["x-tenant"]).toBe("t1");
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
  });

  test("asks only for the status, so a slow response body can't turn a 2xx into a timeout", async () => {
    const seen = stubHandler(() => new Response("ok", { status: 200 }));
    await sendReplay(url, event);
    expect(seen[0]!.init.statusOnly).toBe(true);
  });

  test("omits the event-type header when the type is not a valid slug", async () => {
    const seen = stubHandler(() => new Response(null, { status: 204 }));
    await sendReplay(url, { id: "ev_2", event_type: "Bad\nType" });
    await sendReplay(url, { id: "ev_3" });
    expect(seen.map((s) => "x-chargebee-event-type" in s.headers)).toEqual([false, false]);
  });

  test("reports error statuses as responses", async () => {
    stubHandler(() => new Response("boom", { status: 500 }));
    expect(await sendReplay(url, event)).toMatchObject({ status: 500 });
  });

  test("does not follow redirects and reports where the handler pointed", async () => {
    const elsewhere = "http://127.0.0.1:4000/stolen";
    const seen = stubHandler(() => new Response(null, { status: 307, headers: { location: elsewhere } }));
    expect(await sendReplay(url, event)).toEqual({ status: 307, durationMs: expect.any(Number), location: elsewhere });
    expect(seen).toHaveLength(1);
  });

  test("checks certificates unless --skip-verify is given", async () => {
    const seen = stubHandler(() => new Response("ok", { status: 200 }));
    await sendReplay("https://localhost:8443/x", event);
    await sendReplay("https://localhost:8443/x", event, { skipVerify: true });
    expect(seen[0]!.init.skipVerify).toBeUndefined();
    expect(seen[1]!.init.skipVerify).toBe(true);
  });

  test("explains an untrusted local certificate", async () => {
    stubHandler(() => {
      throw Object.assign(new TypeError("unable to verify the first certificate"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" });
    });
    await expect(sendReplay("https://localhost:8443/x", event)).rejects.toThrow(
      "The CLI doesn't trust localhost's certificate (unable to verify the first certificate). For a local development certificate, run again with --skip-verify.",
    );
  });

  test("reports an unreachable handler", async () => {
    stubHandler(() => { throw new TypeError("fetch failed"); });
    await expect(sendReplay(url, event)).rejects.toThrow(`Unable to reach ${url}. Ensure your local server is running.`);
  });

  test("reports a handler that does not answer in time", async () => {
    stubHandler(({ signal }) => new Promise<Response>((_, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason));
    }));
    await expect(sendReplay(url, event, { timeoutMs: 50 })).rejects.toThrow(`${url} did not respond within 0.05s.`);
  });
});

describe("describeHandlerStatus", () => {
  const url = "http://localhost:6000/event-replay";

  test.each([
    [404, "Your server on localhost:6000 is running, but nothing handles /event-replay. Check that the path in --forward-to matches your webhook route."],
    [401, "pass the same credentials with --basic-auth"],
    [403, "pass the same credentials with --basic-auth"],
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
