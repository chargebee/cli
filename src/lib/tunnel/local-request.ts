import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import http from "node:http";
import https from "node:https";

/**
 * The one HTTP client for requests to the developer's local handler (`listen`
 * forwards and `event replay`). It uses `node:http` / `node:https` rather than
 * `fetch`, so it behaves the same in the Bun binary and the npm build on Node:
 *
 * - `skipVerify` turns certificate checks off for this request only. Node's
 *   `fetch` ignores per-request TLS options, so `--skip-verify` needs this.
 * - `localhost` and `*.localhost` always connect to this machine (RFC 6761),
 *   whatever DNS or the hosts file says.
 * - Redirects are never followed: a 3xx is returned as the response.
 * - `HTTP_PROXY` / `HTTPS_PROXY` are not used, so a payload for a local target
 *   never goes to a proxy. Calls to Chargebee still use `fetch` and the proxy.
 *
 * Nothing here changes process-wide TLS or proxy settings.
 */

export interface LocalRequestInit {
  method: string;
  headers: Headers;
  body?: Buffer | string;
  signal?: AbortSignal;
  /** Don't check the target's certificate. Only for a local target; see `checkSkipVerify`. */
  skipVerify?: boolean;
  /**
   * Resolve as soon as the status and headers arrive, then close the
   * connection without reading the body (`text()` returns ""). For callers
   * that only need the status, such as `event replay`.
   */
  statusOnly?: boolean;
}

/** The parts of a response the CLI reads. A `fetch` `Response` fits, which keeps test doubles simple. */
export interface LocalResponse {
  status: number;
  headers: Headers;
  text(): Promise<string>;
}

/**
 * Headers the client sets itself. `host` must name the target, not the host the
 * relay received the webhook on, or name-based routing in the local server breaks.
 */
const CLIENT_SET_HEADERS = new Set(["host", "content-length"]);

/** Loopback addresses `localhost` and `*.localhost` connect to; both are tried (happy eyeballs). */
const LOCALHOST_ADDRESSES: LookupAddress[] = [
  { address: "127.0.0.1", family: 4 },
  { address: "::1", family: 6 },
];

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

/** True for `localhost` and `*.localhost`: names that always mean this machine. */
export function isLocalhostName(hostname: string): boolean {
  const name = hostname.toLowerCase();
  return name === "localhost" || name.endsWith(".localhost");
}

/**
 * DNS lookup that sends `localhost` and `*.localhost` to loopback and asks the
 * system resolver for anything else. Pinning `localhost` too means a hosts-file
 * entry can't send a forward (possibly with `--skip-verify`) off the machine.
 */
export function localLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  if (!isLocalhostName(hostname)) {
    (dnsLookup as (host: string, opts: LookupOptions, cb: LookupCallback) => void)(hostname, options, callback);
    return;
  }
  const wanted = LOCALHOST_ADDRESSES.filter((a) => !options.family || a.family === options.family);
  if (options.all) callback(null, wanted);
  else callback(null, wanted[0]!.address, wanted[0]!.family);
}

function toHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v);
    else if (value !== undefined) headers.set(name, value);
  }
  return headers;
}

/** Send one request to the local handler and read the whole response (or only its status; see `statusOnly`). */
export function requestLocalHandler(url: string, init: LocalRequestInit): Promise<LocalResponse> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const secure = target.protocol === "https:";
    const body = init.body ?? "";
    const headers: Record<string, string> = {};
    init.headers.forEach((value, name) => {
      if (!CLIENT_SET_HEADERS.has(name)) headers[name] = value;
    });
    headers["content-length"] = String(Buffer.byteLength(body));

    const options: https.RequestOptions = {
      method: init.method,
      headers,
      // A fresh agent per request: no pooled socket is shared between a
      // skip-verify request and a verified one, and no global proxy agent is used.
      agent: false,
      lookup: localLookup as https.RequestOptions["lookup"],
      signal: init.signal,
    };
    if (secure) options.rejectUnauthorized = !init.skipVerify;

    const req = (secure ? https : http).request(target, options, (res) => {
      if (init.statusOnly) {
        resolve({ status: res.statusCode ?? 0, headers: toHeaders(res.headers), text: async () => "" });
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode ?? 0, headers: toHeaders(res.headers), text: async () => text });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}
