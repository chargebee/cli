import { afterEach, describe, expect, test } from "bun:test";

import type { WebhookMsg } from "../../../../lib/protocol/types.js";
import {
  __setHandlerRequestForTest,
  checkSkipVerify,
  describeForwardFailure,
  forward,
  isLoopbackHost,
  resolveForwardTarget,
} from "../../../../lib/tunnel/forwarder.js";
import { resolveHandlerHeaders } from "../../../../lib/tunnel/handler-headers.js";
import type { LocalRequestInit } from "../../../../lib/tunnel/local-request.js";

function tlsError(code: string, message: string): Error {
  return Object.assign(new TypeError(message), { code });
}

const msg: WebhookMsg = {
  type: "webhook",
  request_id: "req_1",
  event_type: "subscription_created",
  method: "POST",
  path: "",
  headers: {
    "content-type": "application/json",
    connection: "keep-alive",
    "keep-alive": "timeout=5",
    "transfer-encoding": "chunked",
    "x-custom": "yes",
  },
  body: Buffer.from('{"id":"sub_1"}', "utf8").toString("base64"),
};

afterEach(() => {
  __setHandlerRequestForTest(null);
});

describe("forward", () => {
  test("strips hop-by-hop headers and injects X-Chargebee-Event-Type", async () => {
    const seen: { url: string; method?: string; headers: Record<string, string>; body: string }[] = [];
    __setHandlerRequestForTest(async (url, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        headers[k] = v;
      });
      seen.push({
        url: String(url),
        method: init?.method,
        headers,
        body: Buffer.isBuffer(init?.body) ? init.body.toString("utf8") : String(init?.body ?? ""),
      });
      return new Response("forwarded", { status: 202, headers: { "x-local": "1" } });
    });

    const resp = await forward("http://localhost:3000/webhook", msg);
    expect(resp).toEqual({
      status: 202,
      headers: { "x-local": "1" },
      body: "forwarded",
    });
    expect(seen[0]?.url).toBe("http://localhost:3000/webhook");
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.body).toBe('{"id":"sub_1"}');
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    expect(seen[0]?.headers["x-custom"]).toBe("yes");
    expect(seen[0]?.headers["x-chargebee-event-type"]).toBe("subscription_created");
    expect(seen[0]?.headers["connection"]).toBeUndefined();
    expect(seen[0]?.headers["keep-alive"]).toBeUndefined();
    expect(seen[0]?.headers["transfer-encoding"]).toBeUndefined();
  });

  test("adds the delivery User-Agent, then the extra headers, which win over the rest", async () => {
    const seen: Record<string, string>[] = [];
    __setHandlerRequestForTest(async (_url, init) => {
      const headers: Record<string, string> = {};
      init.headers.forEach((v, k) => {
        headers[k] = v;
      });
      seen.push(headers);
      return new Response("", { status: 200 });
    });

    await forward("http://localhost:3000/webhook", msg);
    expect(seen[0]?.["user-agent"]).toBe("ChargeBee");
    expect(seen[0]?.["authorization"]).toBeUndefined();

    await forward("http://localhost:3000/webhook", msg, {
      headers: new Headers({ Authorization: "Basic ZGV2OnB3", "X-Custom": "mine", "User-Agent": "test-agent" }),
    });
    expect(seen[1]?.["authorization"]).toBe("Basic ZGV2OnB3");
    expect(seen[1]?.["x-custom"]).toBe("mine");
    expect(seen[1]?.["user-agent"]).toBe("test-agent");
    expect(seen[1]?.["x-chargebee-event-type"]).toBe("subscription_created");
  });

  test("credentials in --forward-to reach the handler as one Authorization header, not in the URL", async () => {
    const seen: { url: string; headers: Headers }[] = [];
    __setHandlerRequestForTest(async (url, init) => {
      seen.push({ url, headers: init.headers });
      return new Response("", { status: 200 });
    });
    const target = resolveForwardTarget("http://dev:p%40ss@localhost:3000/hook");
    if ("error" in target) throw new Error(target.error);
    const headers = await resolveHandlerHeaders({ urlCredentials: target.credentials, env: {} });
    await forward(target.url, msg, { headers });
    expect(seen[0]?.url).toBe("http://localhost:3000/hook");
    expect(seen[0]?.headers.get("authorization")).toBe(`Basic ${Buffer.from("dev:p@ss").toString("base64")}`);
  });

  test.each([
    { label: "connection code in message", error: new Error("fetch failed: ECONNREFUSED 127.0.0.1:3000") },
    { label: "Bun connection error", error: Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ECONNREFUSED" }) },
    { label: "Bun message without code", error: new Error("Unable to connect. Is the computer able to access the url?") },
    { label: "Node nested connection error", error: new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }) },
  ])("explains an unavailable target: $label", async ({ error }) => {
    __setHandlerRequestForTest(async () => { throw error; });
    const failure = await forward("http://localhost:3000/webhook", msg).catch(error => error);
    expect(failure.message).toBe("Unable to forward to http://localhost:3000/webhook. Ensure the server is running and reachable.");
    expect(failure.cause).toBe(error);
  });

  test("rethrows other fetch errors", async () => {
    __setHandlerRequestForTest(async () => {
      throw new Error("the socket hung up");
    });
    await expect(forward("http://localhost:3000/webhook", msg)).rejects.toThrow("the socket hung up");
  });

  test("returns a redirect as the response and checks certificates by default", async () => {
    let init: LocalRequestInit | undefined;
    __setHandlerRequestForTest(async (_url, i) => {
      init = i;
      return new Response(null, { status: 302, headers: { location: "https://example.com/elsewhere" } });
    });
    const resp = await forward("https://localhost:8443/webhook", msg);
    expect(resp.status).toBe(302);
    expect(resp.headers.location).toBe("https://example.com/elsewhere");
    expect(init?.skipVerify).toBeUndefined();
  });

  test("skips certificate checks for this request only with skipVerify", async () => {
    let init: LocalRequestInit | undefined;
    __setHandlerRequestForTest(async (_url, i) => {
      init = i;
      return new Response("ok", { status: 200 });
    });
    await forward("https://app.localhost:8443/webhook", msg, { skipVerify: true });
    expect(init?.skipVerify).toBe(true);
  });

  test.each([
    ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate"],
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "self signed certificate"],
    ["SELF_SIGNED_CERT_IN_CHAIN", "self signed certificate in certificate chain"],
    ["UNABLE_TO_GET_ISSUER_CERT", "unable to get issuer certificate"],
    ["CERT_HAS_EXPIRED", "certificate has expired"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "Hostname/IP does not match certificate's altnames"],
  ])("explains %s for a local target and points at --skip-verify", async (code, text) => {
    const error = tlsError(code, text);
    __setHandlerRequestForTest(async () => { throw error; });
    const failure = await forward("https://127.0.0.1:443/webhook", msg).catch((e) => e);
    expect(failure.message).toBe(
      `The CLI doesn't trust 127.0.0.1's certificate (${text}). For a local development certificate, run again with --skip-verify.`,
    );
    expect(failure.cause).toBe(error);
  });

  test("points a non-local target at NODE_EXTRA_CA_CERTS, not --skip-verify", async () => {
    __setHandlerRequestForTest(async () => { throw tlsError("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate"); });
    const failure = await forward("https://dashboard.example.test/webhook", msg).catch((e) => e);
    expect(failure.message).toContain("doesn't trust dashboard.example.test's certificate");
    expect(failure.message).toContain("NODE_EXTRA_CA_CERTS=/path/to/ca.pem");
    expect(failure.message).not.toContain("--skip-verify");
  });

  test("explains a reset from an HTTPS-only server", async () => {
    __setHandlerRequestForTest(async () => { throw tlsError("ECONNRESET", "socket hang up"); });
    const plain = await forward("http://app.localhost/webhook", msg).catch((e) => e);
    expect(plain.message).toBe("app.localhost closed the connection. If it only accepts HTTPS, use https:// in --forward-to.");
    const secure = await forward("https://app.localhost/webhook", msg).catch((e) => e);
    expect(secure.message).toBe("app.localhost closed the connection before replying.");
  });

  test("reports the default timeout as a timeout, not a raw abort", async () => {
    const realTimeout = AbortSignal.timeout;
    const asked: number[] = [];
    AbortSignal.timeout = (ms: number) => { asked.push(ms); return realTimeout.call(AbortSignal, 10); };
    try {
      __setHandlerRequestForTest((_url, init) => new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
      }));
      const failure = await forward("http://localhost:3000/webhook", msg).catch((e) => e);
      expect(asked).toEqual([8000]);
      expect(failure.message).toBe("http://localhost:3000/webhook did not respond within 8s.");
      expect(failure.cause).toMatchObject({ name: "AbortError" });
    } finally {
      AbortSignal.timeout = realTimeout;
    }
  });

  test("keeps the original error when the caller's own signal aborts", async () => {
    const ac = new AbortController();
    const abortError = new DOMException("The operation was aborted.", "AbortError");
    __setHandlerRequestForTest(async () => { ac.abort(); throw abortError; });
    const failure = await forward("http://localhost:3000/webhook", msg, { signal: ac.signal }).catch((e) => e);
    expect(failure).toBe(abortError);
  });

  test("forwards a caller abort signal", async () => {
    const ac = new AbortController();
    let passed: AbortSignal | undefined;
    __setHandlerRequestForTest(async (_url, init) => {
      passed = init?.signal as AbortSignal | undefined;
      return new Response("ok", { status: 200 });
    });
    await forward("http://localhost:3000/webhook", msg, { signal: ac.signal });
    expect(passed).toBe(ac.signal);
  });

  test("omits X-Chargebee-Event-Type rather than pass through a hostile value", async () => {
    let headers: Record<string, string> = {};
    __setHandlerRequestForTest(async (_url, init) => {
      const h: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        h[k] = v;
      });
      headers = h;
      return new Response("ok", { status: 200 });
    });

    await forward("http://localhost:3000/webhook", {
      ...msg,
      event_type: "subscription_created\r\nX-Injected: yes",
    });
    expect(headers["x-chargebee-event-type"]).toBeUndefined();
    expect(headers["x-injected"]).toBeUndefined();
  });

  test("keeps X-Chargebee-Event-Type for a well-formed event type", async () => {
    let headers: Record<string, string> = {};
    __setHandlerRequestForTest(async (_url, init) => {
      const h: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => {
        h[k] = v;
      });
      headers = h;
      return new Response("ok", { status: 200 });
    });

    await forward("http://localhost:3000/webhook", { ...msg, event_type: "invoice_generated" });
    expect(headers["x-chargebee-event-type"]).toBe("invoice_generated");
  });
});

describe("isLoopbackHost", () => {
  test.each(["localhost", "LOCALHOST", "app.localhost", "a.b.localhost", "127.0.0.1", "127.1.2.3", "::1"])(
    "%s is local",
    (host) => expect(isLoopbackHost(host)).toBe(true),
  );
  test.each([
    "localhost.example.com",
    "127.0.0.1.nip.io",
    "mylocalhost",
    "app.test",
    "0.0.0.0",
    "128.0.0.1",
    "10.0.0.5",
    "::ffff:127.0.0.1",
  ])("%s is not", (host) => expect(isLoopbackHost(host)).toBe(false));
});

describe("checkSkipVerify", () => {
  test.each([
    "https://localhost:8443/x",
    "https://dashboard.app.localhost/x",
    "https://127.0.0.1:443/x",
    "https://[::1]:8443/x",
  ])("allows local HTTPS target %s with a session notice", (url) => {
    expect(checkSkipVerify(url)).toEqual({ notice: "Local HTTPS target: certificate not verified (--skip-verify)" });
  });

  test.each([
    ["https://example.com/x", "example.com"],
    ["https://dashboard.app.test/x", "dashboard.app.test"],
    ["https://192.168.1.10/x", "192.168.1.10"],
    ["https://localhost.example.com/x", "localhost.example.com"],
  ])("refuses %s", (url, host) => {
    const result = checkSkipVerify(url);
    expect("error" in result && result.error).toContain(`--skip-verify only applies to local targets`);
    expect("error" in result && result.error).toContain(`${host} is not one`);
    expect("error" in result && result.error).toContain("NODE_EXTRA_CA_CERTS");
  });

  test("warns that it does nothing for http://", () => {
    expect(checkSkipVerify("http://localhost:3000/x")).toEqual({
      warning: "--skip-verify has no effect: http://localhost:3000/x uses http://.",
    });
  });
});

describe("describeForwardFailure", () => {
  test("returns nothing for errors it can't improve on", () => {
    expect(describeForwardFailure("http://localhost/x", new Error("other"))).toBeUndefined();
    expect(describeForwardFailure("http://localhost/x", null)).toBeUndefined();
  });

  test("reads a code nested in cause (Node)", () => {
    const err = new TypeError("fetch failed", { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } });
    expect(describeForwardFailure("https://localhost/x", err)).toContain("doesn't trust localhost's certificate (fetch failed)");
  });
});

describe("resolveForwardTarget", () => {
  test.each([
    ["localhost:3000/webhook", "http://localhost:3000/webhook"],
    ["localhost:4000/hook", "http://localhost:4000/hook"],
    ["http://localhost:3000/webhook", "http://localhost:3000/webhook"],
    ["https://127.0.0.1:9/wh", "https://127.0.0.1:9/wh"],
    ["3000", "http://localhost:3000"],
    [":3000", "http://localhost:3000"],
    ["3000/webhook", "http://localhost:3000/webhook"],
    [":3000/webhook", "http://localhost:3000/webhook"],
    ["::1", "http://[::1]"],
    ["::1:3000/x", "http://[::1]:3000/x"],
    ["[::1]:3000/x", "http://[::1]:3000/x"],
    ["http://[::1]:3000/x", "http://[::1]:3000/x"],
    ["127.0.0.2:3000", "http://127.0.0.2:3000"],
    ["http://127.255.0.1:3000/x", "http://127.255.0.1:3000/x"],
  ])("accepts %s -> %s with no warning", (input, expected) => {
    const result = resolveForwardTarget(input);
    expect(result).toEqual({ url: expected });
  });

  test.each([
    ["443", "https://localhost:443"],
    [":443/webhook", "https://localhost:443/webhook"],
    ["localhost:443/webhook", "https://localhost:443/webhook"],
    ["127.0.0.1:443/webhook/service", "https://127.0.0.1:443/webhook/service"],
    ["[::1]:443/x", "https://[::1]:443/x"],
    ["::1:443/x", "https://[::1]:443/x"],
  ])("turns port-443 shorthand %s into %s", (input, expected) => {
    expect(resolveForwardTarget(input)).toEqual({ url: expected });
  });

  test("keeps shorthand on other ports, and explicit schemes, as given", () => {
    expect(resolveForwardTarget("localhost:4430")).toEqual({ url: "http://localhost:4430" });
    expect(resolveForwardTarget("https://localhost:443/x")).toEqual({ url: "https://localhost:443/x" });
  });

  test("warns about an explicit http:// on port 443", () => {
    expect(resolveForwardTarget("http://127.0.0.1:443/x")).toEqual({
      url: "http://127.0.0.1:443/x",
      warning: "--forward-to uses http:// on port 443, which usually expects https://.",
    });
  });

  test("gives both warnings for a non-loopback http:// target on port 443", () => {
    const result = resolveForwardTarget("http://example.com:443/x");
    expect("warning" in result && result.warning?.split("\n")).toEqual([
      "--forward-to points at a non-loopback host (example.com); webhook payloads may contain customer data.",
      "--forward-to uses http:// on port 443, which usually expects https://.",
    ]);
  });

  test("treats a *.localhost URL as local (no warning)", () => {
    expect(resolveForwardTarget("https://dashboard.app.localhost/webhook")).toEqual({
      url: "https://dashboard.app.localhost/webhook",
    });
  });

  test("warns once for a non-loopback https target", () => {
    const result = resolveForwardTarget("https://example.com/x");
    expect(result).toEqual({
      url: "https://example.com/x",
      warning: expect.stringContaining("non-loopback host (example.com)"),
    });
  });

  test.each([["http://0.0.0.0:3000"], ["http://128.0.0.1:3000"], ["http://10.0.0.5:3000"]])(
    "warns for %s",
    (input) => {
      const result = resolveForwardTarget(input);
      expect("warning" in result && result.warning).toContain("non-loopback host");
    },
  );

  test("takes credentials out of the URL, so they're never printed", () => {
    expect(resolveForwardTarget("https://dev:p%40ss@app.localhost:8443/webhooks")).toEqual({
      url: "https://app.localhost:8443/webhooks",
      credentials: { username: "dev", password: "p@ss" },
    });
  });

  test("keeps the warning alongside credentials for a remote target", () => {
    const result = resolveForwardTarget("https://dev:pw@staging.example.com/webhooks");
    expect(result).toMatchObject({
      url: "https://staging.example.com/webhooks",
      credentials: { username: "dev", password: "pw" },
    });
    expect("warning" in result && result.warning).toContain("non-loopback host");
  });

  test("hides credentials when it echoes a rejected target", () => {
    const result = resolveForwardTarget("ftp://dev:s3cret@example.com/x");
    expect("error" in result && result.error).toContain('"ftp://***@example.com/x"');
    expect(JSON.stringify(result)).not.toContain("s3cret");
  });

  test.each([
    ["/webhook"],
    [""],
    ["   "],
    ["httpfoo:3000"],
    ["httpfoo"],
    ["ftp://example.com/x"],
  ])("rejects %s", (input) => {
    const result = resolveForwardTarget(input);
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error).toContain("--forward-to");
    }
  });
});
