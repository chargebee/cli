/**
 * `requestLocalHandler` against real local servers: plain HTTP, and HTTPS with a
 * self-signed certificate generated for this run (no key is committed: the
 * repo's secret scan rejects private keys). The HTTPS cases need `openssl`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { WebhookMsg } from "../../../../lib/protocol/types.js";
import { forward, resolveForwardTarget } from "../../../../lib/tunnel/forwarder.js";
import { resolveHandlerHeaders } from "../../../../lib/tunnel/handler-headers.js";
import { isLocalhostName, localLookup, requestLocalHandler } from "../../../../lib/tunnel/local-request.js";

type Seen = { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string };

const seen: Seen[] = [];

function handler(req: http.IncomingMessage, res: http.ServerResponse): void {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url === "/open-body") {
      // Answer, then keep the body open, like a handler that streams or hangs after replying.
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("started");
      return;
    }
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "https://example.com/elsewhere" });
      res.end();
      return;
    }
    res.setHeader("set-cookie", ["a=1", "b=2"]);
    res.writeHead(201, { "x-local": "yes" });
    res.end("handled");
  });
}

function listen(server: http.Server | https.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

let httpServer: http.Server;
let httpPort: number;
let httpsServer: https.Server | undefined;
let httpsPort = 0;
let certDir: string | undefined;

beforeAll(async () => {
  httpServer = http.createServer(handler);
  httpPort = await listen(httpServer);
  if (!hasOpenssl) return;
  certDir = mkdtempSync(join(tmpdir(), "cb-local-tls-"));
  const key = join(certDir, "key.pem");
  const cert = join(certDir, "cert.pem");
  const made = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-keyout", key, "-out", cert,
  ]);
  if (made.status !== 0) throw new Error(`openssl failed: ${made.stderr}`);
  httpsServer = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, handler);
  httpsPort = await listen(httpsServer);
});

afterAll(() => {
  httpServer.closeAllConnections();
  httpServer.close();
  httpsServer?.close();
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

function post(url: string, extra: Partial<Parameters<typeof requestLocalHandler>[1]> = {}) {
  return requestLocalHandler(url, {
    method: "POST",
    headers: new Headers({ "content-type": "application/json", host: "relay.example.com", "content-length": "999" }),
    body: Buffer.from('{"id":"ev_1"}'),
    ...extra,
  });
}

describe("requestLocalHandler over HTTP", () => {
  test("sends the method, headers and body, and reads the whole response", async () => {
    seen.length = 0;
    const resp = await post(`http://127.0.0.1:${httpPort}/hook`);
    expect(resp.status).toBe(201);
    expect(resp.headers.get("x-local")).toBe("yes");
    expect(resp.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(await resp.text()).toBe("handled");
    expect(seen[0]).toMatchObject({ method: "POST", url: "/hook", body: '{"id":"ev_1"}' });
    expect(seen[0]!.headers["content-type"]).toBe("application/json");
  });

  test("names the target in Host and sets Content-Length itself", async () => {
    seen.length = 0;
    await post(`http://127.0.0.1:${httpPort}/hook`);
    expect(seen[0]!.headers.host).toBe(`127.0.0.1:${httpPort}`);
    expect(seen[0]!.headers["content-length"]).toBe("13");
  });

  test("sends an empty body when there is none", async () => {
    seen.length = 0;
    const resp = await requestLocalHandler(`http://127.0.0.1:${httpPort}/empty`, { method: "POST", headers: new Headers() });
    expect(resp.status).toBe(201);
    expect(seen[0]).toMatchObject({ body: "" });
    expect(seen[0]!.headers["content-length"]).toBe("0");
  });

  test("returns a redirect instead of following it", async () => {
    seen.length = 0;
    const resp = await post(`http://127.0.0.1:${httpPort}/redirect`);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("https://example.com/elsewhere");
    expect(seen).toHaveLength(1);
  });

  test("connects a *.localhost name to this machine without DNS", async () => {
    seen.length = 0;
    const resp = await post(`http://dashboard.app.localhost:${httpPort}/hook`);
    expect(resp.status).toBe(201);
    expect(seen[0]!.headers.host).toBe(`dashboard.app.localhost:${httpPort}`);
  });

  test("does not use HTTP_PROXY / HTTPS_PROXY", async () => {
    const saved = { HTTP_PROXY: process.env.HTTP_PROXY, HTTPS_PROXY: process.env.HTTPS_PROXY };
    // Nothing listens on port 9: a request routed through this proxy would fail.
    process.env.HTTP_PROXY = "http://127.0.0.1:9";
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    try {
      expect((await post(`http://127.0.0.1:${httpPort}/hook`)).status).toBe(201);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  test("rejects when the caller aborts", async () => {
    await expect(post(`http://127.0.0.1:${httpPort}/hook`, { signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: "AbortError",
    });
  });

  test("statusOnly resolves on the status and closes the connection without reading the body", async () => {
    const url = `http://127.0.0.1:${httpPort}/open-body`;
    const quick = await post(url, { statusOnly: true, signal: AbortSignal.timeout(2000) });
    expect(quick.status).toBe(200);
    expect(quick.headers.get("content-type")).toBe("text/plain");
    expect(await quick.text()).toBe("");
    // Without it, the same response is still being read when the signal fires.
    await expect(post(url, { signal: AbortSignal.timeout(200) })).rejects.toBeInstanceOf(Error);
  });

  test("connects localhost to loopback", async () => {
    expect((await post(`http://localhost:${httpPort}/hook`)).status).toBe(201);
  });

  test("rejects with ECONNREFUSED when nothing is listening", async () => {
    await expect(post("http://127.0.0.1:9/hook")).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});

describe.skipIf(!hasOpenssl)("requestLocalHandler over HTTPS (self-signed)", () => {
  test("checks the certificate by default", async () => {
    await expect(post(`https://localhost:${httpsPort}/hook`)).rejects.toMatchObject({
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
  });

  test("skips the check with skipVerify, for that request only", async () => {
    expect((await post(`https://localhost:${httpsPort}/hook`, { skipVerify: true })).status).toBe(201);
    // A later request to the same server, without skipVerify, is checked again.
    await expect(post(`https://localhost:${httpsPort}/hook`)).rejects.toMatchObject({
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
  });

  test("works for a *.localhost name the certificate doesn't cover", async () => {
    expect((await post(`https://dashboard.app.localhost:${httpsPort}/hook`, { skipVerify: true })).status).toBe(201);
  });
});

describe("forward with Basic auth, end to end", () => {
  const msg: WebhookMsg = {
    type: "webhook",
    request_id: "req_1",
    event_type: "customer_created",
    method: "POST",
    path: "",
    headers: { "content-type": "application/json" },
    body: Buffer.from("{}").toString("base64"),
  };

  test("credentials in --forward-to reach the handler as one Authorization header", async () => {
    const target = resolveForwardTarget(`http://dev:p%40ss@127.0.0.1:${httpPort}/hook`);
    if ("error" in target) throw new Error(target.error);
    expect(target.url).toBe(`http://127.0.0.1:${httpPort}/hook`);
    const headers = await resolveHandlerHeaders({ urlCredentials: target.credentials, env: {} });
    const before = seen.length;
    const resp = await forward(target.url, msg, { headers });
    expect(resp.status).toBe(201);
    const got = seen[before]!;
    expect(got.url).toBe("/hook");
    expect(got.headers.authorization).toBe(`Basic ${Buffer.from("dev:p@ss").toString("base64")}`);
    expect(got.headers["user-agent"]).toBe("ChargeBee");
  });

  test("a URL without credentials sends no Authorization", async () => {
    const before = seen.length;
    await forward(`http://127.0.0.1:${httpPort}/hook`, msg);
    expect(seen[before]!.headers.authorization).toBeUndefined();
  });
});

describe("localLookup", () => {
  function lookup(host: string, options: Parameters<typeof localLookup>[1]) {
    return new Promise<unknown>((resolve, reject) => {
      localLookup(host, options, (err, address, family) => (err ? reject(err) : resolve({ address, family })));
    });
  }

  test("maps bare localhost to loopback too, whatever the hosts file says", async () => {
    expect(await lookup("localhost", {})).toEqual({ address: "127.0.0.1", family: 4 });
    expect(await lookup("LocalHost", { family: 6 })).toEqual({ address: "::1", family: 6 });
    expect(await lookup("localhost", { all: true })).toEqual({
      address: [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }],
      family: undefined,
    });
  });

  test("maps *.localhost to loopback, honouring all and family", async () => {
    expect(await lookup("App.Localhost", {})).toEqual({ address: "127.0.0.1", family: 4 });
    expect(await lookup("a.b.localhost", { family: 6 })).toEqual({ address: "::1", family: 6 });
    expect(await lookup("app.localhost", { all: true })).toEqual({
      address: [{ address: "127.0.0.1", family: 4 }, { address: "::1", family: 6 }],
      family: undefined,
    });
  });

  test("asks the system resolver for anything else", async () => {
    const result = (await lookup("127.0.0.1", {})) as { address: string };
    expect(result.address).toBe("127.0.0.1");
  });

  test("isLocalhostName matches localhost and *.localhost only", () => {
    expect(["localhost", "LOCALHOST", "app.localhost", "a.b.localhost"].every(isLocalhostName)).toBe(true);
    expect(["localhost.example.com", "notlocalhost", "127.0.0.1", "app.test"].some(isLocalhostName)).toBe(false);
  });
});
