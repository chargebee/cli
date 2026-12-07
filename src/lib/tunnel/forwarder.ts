import type { WebhookMsg, ProxyResponse } from "../protocol/types.js";
import { applyHandlerHeaders, redactUrlCredentials, splitUrlCredentials, type BasicCredentials } from "./handler-headers.js";
import { requestLocalHandler, type LocalRequestInit, type LocalResponse } from "./local-request.js";

/**
 * Hop-by-hop headers must not be forwarded between proxies (RFC 7230 §6.1).
 * Stripping them prevents downstream HTTP servers from misinterpreting connection state.
 */
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "transfer-encoding",
  "te", "trailer", "upgrade", "proxy-authorization",
]);

type LocalRequestFn = (url: string, init: LocalRequestInit) => Promise<LocalResponse>;

let requestImpl: LocalRequestFn = requestLocalHandler;

/** TEST-ONLY: replace the request to the local handler (pass null to restore). */
export function __setHandlerRequestForTest(fn: LocalRequestFn | null): void {
  requestImpl = fn ?? requestLocalHandler;
}

/** Send a request to the developer's local handler (replaced by `__setHandlerRequestForTest`). */
export function sendToLocalHandler(url: string, init: LocalRequestInit): Promise<LocalResponse> {
  return requestImpl(url, init);
}

export type ForwardTargetResult =
  /** `url` never holds credentials: they're taken out into `credentials`. */
  | { url: string; warning?: string; credentials?: BasicCredentials }
  | { error: string };

/**
 * `localhost`, a `*.localhost` name (RFC 6761 reserves them for loopback, and
 * the local request always connects them there), any 127.0.0.0/8 address, or
 * the IPv6 loopback (brackets already stripped). Decided by name only, never by DNS.
 */
export function isLoopbackHost(hostname: string): boolean {
  const name = hostname.toLowerCase();
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name === "::1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name)
  );
}

/** Hostname of an absolute URL, without IPv6 brackets. */
export function forwardHostname(url: string): string {
  return new URL(url).hostname.replace(/^\[|\]$/g, "");
}

const LOCAL_TARGETS = "localhost, *.localhost, 127.x.x.x or ::1";
const EXTRA_CA_HINT = "To trust your own CA instead, start the CLI with NODE_EXTRA_CA_CERTS=/path/to/ca.pem (the CA's PEM file, not the site's certificate).";

/**
 * `--skip-verify` turns off certificate checks for forwards only, and only to a
 * target on this machine, decided by name before anything connects.
 * Returns an error for any other target, a warning when it has no effect
 * (plain http://), and the one-line notice to show for the session otherwise.
 */
export function checkSkipVerify(url: string): { error: string } | { warning: string } | { notice: string } {
  const hostname = forwardHostname(url);
  if (!isLoopbackHost(hostname)) {
    return {
      error:
        `--skip-verify only applies to local targets (${LOCAL_TARGETS}); ${hostname} is not one.\n\n` +
        `  ${EXTRA_CA_HINT}`,
    };
  }
  if (new URL(url).protocol !== "https:") {
    return { warning: `--skip-verify has no effect: ${url} uses http://.` };
  }
  return { notice: "Local HTTPS target: certificate not verified (--skip-verify)" };
}

/** TLS failures that mean "this certificate isn't trusted", as Bun and Node report them. */
const UNTRUSTED_CERT_CODES = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function errorCode(err: unknown): string | undefined {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Explain a failed request to the developer's handler in plain words, or return
 * undefined when there is nothing better to say than the error itself.
 * Shared by `listen` and `event replay`.
 */
export function describeForwardFailure(url: string, err: unknown): string | undefined {
  const hostname = forwardHostname(url);
  const code = errorCode(err);
  if (code && UNTRUSTED_CERT_CODES.has(code)) {
    // Node adds "; if the root CA is installed locally, try running Node.js with …", which isn't a CLI option.
    const detail = err instanceof Error ? err.message.split(";")[0]!.trim() : "";
    const reason = detail ? ` (${detail})` : "";
    const hint = isLoopbackHost(hostname)
      ? "For a local development certificate, run again with --skip-verify."
      : EXTRA_CA_HINT;
    return `The CLI doesn't trust ${hostname}'s certificate${reason}. ${hint}`;
  }
  if (code === "ECONNRESET") {
    return new URL(url).protocol === "http:"
      ? `${hostname} closed the connection. If it only accepts HTTPS, use https:// in --forward-to.`
      : `${hostname} closed the connection before replying.`;
  }
  return undefined;
}

export interface ForwardOptions {
  /** Defaults to an 8s timeout. */
  signal?: AbortSignal;
  /** Don't check the target's certificate. Only valid for a local target; see `checkSkipVerify`. */
  skipVerify?: boolean;
  /** Basic auth and `-H` headers from `resolveHandlerHeaders`; they replace headers of the same name. */
  headers?: Headers;
}

const FORWARD_TO_EXAMPLE = "Example: --forward-to http://localhost:3000/webhook";

/** How long `listen` waits for the local handler's full response. */
const FORWARD_TIMEOUT_MS = 8000;

/** Chargebee event type names are lowercase dotted/underscored slugs; anything else can't be a real one. */
const EVENT_TYPE_HEADER_RE = /^[a-z0-9_.:-]+$/;

/**
 * Set `X-Chargebee-Event-Type` so a handler can branch without parsing the body.
 * Shared by `listen` and `event replay` so both deliver the same header. A value
 * that isn't a valid event-type slug is untrusted and the header is left out
 * rather than passed through.
 */
export function setEventTypeHeader(headers: Headers, eventType: unknown): void {
  if (typeof eventType === "string" && EVENT_TYPE_HEADER_RE.test(eventType)) {
    headers.set("X-Chargebee-Event-Type", eventType);
  }
}

/**
 * Validate and normalize a `--forward-to` value into an absolute http(s) URL.
 *
 * A bare port (`3000`, `:3000`) is shorthand for `http://localhost:<port>`.
 * A bare loopback host (`localhost`, `127.x.x.x`, `::1`, `[::1]`), with or
 * without a port/path, is shorthand for the same host under `http://`.
 * Port 443 is the HTTPS port, so shorthand with it gets `https://` instead,
 * and an explicit `http://…:443` carries a warning.
 * Anything else — a relative path, a bare non-loopback host, or an
 * unparsable/non-http(s) URL — is rejected rather than guessed at. A resolved
 * non-loopback target carries a `warning`, since webhook payloads may contain
 * customer data. Credentials in the URL (`https://user:pass@host/…`) come back
 * separately, decoded, and are left out of `url` and of every message.
 */
export function resolveForwardTarget(raw: string): ForwardTargetResult {
  const value = raw.trim();
  const shown = redactUrlCredentials(raw);
  if (!value) {
    return { error: `--forward-to must not be empty.\n\n  ${FORWARD_TO_EXAMPLE}` };
  }

  const portOnly = /^:?(\d+)(\/.*)?$/.exec(value);
  const loopbackShorthand =
    /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|\[::1\])(:\d+)?(\/.*)?$/i.exec(value);

  let candidate: string;
  if (/^https?:\/\//i.test(value)) {
    candidate = value;
  } else if (portOnly) {
    const port = portOnly[1]!;
    candidate = `${schemeForPort(port)}://localhost:${port}${portOnly[2] ?? ""}`;
  } else if (loopbackShorthand) {
    const [, host, port = "", path = ""] = loopbackShorthand;
    candidate = `${schemeForPort(port.slice(1))}://${host === "::1" ? "[::1]" : host}${port}${path}`;
  } else {
    return {
      error:
        `--forward-to "${shown}" is not a valid URL. Use a full http:// or https:// URL, or just a port.\n\n  ${FORWARD_TO_EXAMPLE}`,
    };
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { error: `--forward-to "${shown}" is not a valid URL.\n\n  ${FORWARD_TO_EXAMPLE}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      error: `--forward-to "${shown}" must use http:// or https://.\n\n  ${FORWARD_TO_EXAMPLE}`,
    };
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const warnings: string[] = [];
  if (!isLoopbackHost(hostname)) {
    warnings.push(`--forward-to points at a non-loopback host (${hostname}); webhook payloads may contain customer data.`);
  }
  if (url.protocol === "http:" && url.port === "443") {
    warnings.push(`--forward-to uses http:// on port 443, which usually expects https://.`);
  }
  const { url: printable, credentials } = splitUrlCredentials(candidate);
  const target = credentials ? { url: printable, credentials } : { url: printable };
  return warnings.length > 0 ? { ...target, warning: warnings.join("\n") } : target;
}

/** Shorthand targets get `https://` on the HTTPS port and `http://` everywhere else. */
function schemeForPort(port: string): "http" | "https" {
  return port === "443" ? "https" : "http";
}

/**
 * Forward a webhook to a local HTTP server and return its response.
 *
 * Body is decoded from base64 (relay-side encoding). Hop-by-hop headers are stripped.
 * `X-Chargebee-Event-Type` is injected, when it matches the expected event-name
 * shape, so consumers can branch without parsing the body — an `event_type` the
 * relay didn't send in that shape is untrusted and the header is omitted rather
 * than passed through as a header value. `User-Agent: ChargeBee` is added as in
 * a real delivery, then `opts.headers` (Basic auth, `-H`), which win over the rest.
 * Default timeout is 8s. Redirects are never followed: a 3xx is returned as the
 * response, so an event can't be bounced to another host. Connection and
 * certificate failures are explained in plain words.
 */
export async function forward(
  targetURL: string,
  msg: WebhookMsg,
  opts: ForwardOptions = {},
): Promise<ProxyResponse> {
  const body = Buffer.from(msg.body, "base64");

  const headers = new Headers();
  for (const [k, v] of Object.entries(msg.headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase())) {
      headers.set(k, v);
    }
  }
  setEventTypeHeader(headers, msg.event_type);
  applyHandlerHeaders(headers, opts.headers);

  const timeout = opts.signal ? undefined : AbortSignal.timeout(FORWARD_TIMEOUT_MS);
  const resp = await requestImpl(targetURL, {
    method: msg.method,
    headers,
    body,
    signal: opts.signal ?? timeout,
    skipVerify: opts.skipVerify,
  }).catch((err: Error) => {
    // Only the default timeout is reported as one; a caller's signal keeps its own error.
    if (timeout?.aborted) {
      throw new Error(`${targetURL} did not respond within ${FORWARD_TIMEOUT_MS / 1000}s.`, { cause: err });
    }
    const connectionError = err as Error & { code?: string; cause?: { code?: string } };
    if (
      connectionError.code === "ECONNREFUSED" ||
      connectionError.cause?.code === "ECONNREFUSED" ||
      /ECONNREFUSED|Unable to connect/i.test(err.message)
    ) {
      throw new Error(`Unable to forward to ${targetURL}. Ensure the server is running and reachable.`, { cause: err });
    }
    const explained = describeForwardFailure(targetURL, err);
    if (explained) throw new Error(explained, { cause: err });
    throw err;
  });

  const respBody = await resp.text();
  const respHeaders: Record<string, string> = {};
  resp.headers.forEach((v, k) => {
    respHeaders[k] = v;
  });

  return { status: resp.status, headers: respHeaders, body: respBody };
}
