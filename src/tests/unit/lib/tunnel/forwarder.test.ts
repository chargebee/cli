import { afterEach, describe, expect, test } from "bun:test";

import type { WebhookMsg } from "../../../../lib/protocol/types.js";
import {
  __setFetchForTest,
  checkSkipVerify,
  describeForwardFailure,
  forward,
  isLoopbackHost,
  resolveForwardTarget,
} from "../../../../lib/tunnel/forwarder.js";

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
  __setFetchForTest(null);
});

describe("forward", () => {
  test("strips hop-by-hop headers and injects X-Chargebee-Event-Type", async () => {
    const seen: { url: string; method?: string; headers: Record<string, string>; body: string }[] = [];
    __setFetchForTest(async (url, init) => {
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

  test.each([
    { label: "connection code in message", error: new Error("fetch failed: ECONNREFUSED 127.0.0.1:3000") },
    { label: "Bun connection error", error: Object.assign(new Error("Unable to connect. Is the computer able to access the url?"), { code: "ECONNREFUSED" }) },
    { label: "Bun message without code", error: new Error("Unable to connect. Is the computer able to access the url?") },
    { label: "Node nested connection error", error: new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }) },
  ])("explains an unavailable target: $label", async ({ error }) => {
    __setFetchForTest(async () => { throw error; });
    const failure = await forward("http://localhost:3000/webhook", msg).catch(error => error);
    expect(failure.message).toBe("Unable to forward to http://localhost:3000/webhook. Ensure the server is running and reachable.");
    expect(failure.cause).toBe(error);
  });

  test("rethrows other fetch errors", async () => {
    __setFetchForTest(async () => {
      throw new Error("the socket hung up");
    });
    await expect(forward("http://localhost:3000/webhook", msg)).rejects.toThrow("the socket hung up");
  });

  test("never follows a redirect and checks certificates by default", async () => {
    let init: BunFetchRequestInit | undefined;
    __setFetchForTest(async (_url, i) => {
      init = i as BunFetchRequestInit;
      return new Response(null, { status: 302, headers: { location: "https://example.com/elsewhere" } });
    });
    const resp = await forward("https://localhost:8443/webhook", msg);
    expect(resp.status).toBe(302);
    expect(resp.headers.location).toBe("https://example.com/elsewhere");
    expect(init?.redirect).toBe("manual");
    expect(init?.tls).toBeUndefined();
  });

  test("skips certificate checks for this request only with skipVerify", async () => {
    let init: BunFetchRequestInit | undefined;
    __setFetchForTest(async (_url, i) => {
      init = i as BunFetchRequestInit;
      return new Response("ok", { status: 200 });
    });
    await forward("https://app.localhost:8443/webhook", msg, { skipVerify: true });
    expect(init?.tls).toEqual({ rejectUnauthorized: false });
    expect(init?.redirect).toBe("manual");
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
    __setFetchForTest(async () => { throw error; });
    const failure = await forward("https://127.0.0.1:443/webhook", msg).catch((e) => e);
    expect(failure.message).toBe(
      `The CLI doesn't trust 127.0.0.1's certificate (${text}). For a local development certificate, run again with --skip-verify.`,
    );
    expect(failure.cause).toBe(error);
  });

  test("points a non-local target at NODE_EXTRA_CA_CERTS, not --skip-verify", async () => {
    __setFetchForTest(async () => { throw tlsError("UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate"); });
    const failure = await forward("https://dashboard.example.test/webhook", msg).catch((e) => e);
    expect(failure.message).toContain("doesn't trust dashboard.example.test's certificate");
    expect(failure.message).toContain("NODE_EXTRA_CA_CERTS=/path/to/ca.pem");
    expect(failure.message).not.toContain("--skip-verify");
  });

  test("explains a reset from an HTTPS-only server and drops Bun's fetch hint", async () => {
    const bunText = "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()";
    __setFetchForTest(async () => { throw tlsError("ECONNRESET", bunText); });
    const plain = await forward("http://app.localhost/webhook", msg).catch((e) => e);
    expect(plain.message).toBe("app.localhost closed the connection. If it only accepts HTTPS, use https:// in --forward-to.");
    const secure = await forward("https://app.localhost/webhook", msg).catch((e) => e);
    expect(secure.message).toBe("app.localhost closed the connection before replying.");
  });

  test("drops Bun's fetch hint from other errors", async () => {
    __setFetchForTest(async () => {
      throw new Error("Something odd. For more information, pass `verbose: true` in the second argument to fetch()");
    });
    const failure = await forward("http://localhost:3000/webhook", msg).catch((e) => e);
    expect(failure.message).toBe("Something odd.");
  });

  test("forwards a caller abort signal", async () => {
    const ac = new AbortController();
    let passed: AbortSignal | undefined;
    __setFetchForTest(async (_url, init) => {
      passed = init?.signal as AbortSignal | undefined;
      return new Response("ok", { status: 200 });
    });
    await forward("http://localhost:3000/webhook", msg, { signal: ac.signal });
    expect(passed).toBe(ac.signal);
  });

  test("omits X-Chargebee-Event-Type rather than pass through a hostile value", async () => {
    let headers: Record<string, string> = {};
    __setFetchForTest(async (_url, init) => {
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
    __setFetchForTest(async (_url, init) => {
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
