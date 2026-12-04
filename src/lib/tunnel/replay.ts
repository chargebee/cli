import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import {
  describeForwardFailure,
  fetchLocalHandler,
  forwardHostname,
  handlerRequestInit,
  isLoopbackHost,
  resolveForwardTarget,
  setEventTypeHeader,
} from "./forwarder.js";

/**
 * `chargebee event replay`: the CLI POSTs a past event to a handler on this
 * machine. Unlike `listen` (which warns on a remote target), replay only ever
 * sends to loopback, with no override: a deployed endpoint is a job for Resend,
 * where Chargebee's delivery system sends with the endpoint's real credentials.
 */

/**
 * Why `event replay` failed. One code per failure, used as both the `--json`
 * `error.code` and the telemetry error category, so tests and consumers import
 * these instead of repeating the strings.
 */
export const ReplayErrorCode = {
  INVALID_FORWARD_TO: "replay_invalid_forward_to",
  TARGET_REFUSED: "replay_target_refused",
  LIVE_SITE_REFUSED: "replay_live_site_refused",
  HANDLER_ERROR: "replay_handler_error",
  UNREACHABLE: "replay_unreachable",
} as const;

export type ReplayErrorCode = (typeof ReplayErrorCode)[keyof typeof ReplayErrorCode];

/** Same per-request budget `listen` gives a local handler. */
export const REPLAY_TIMEOUT_MS = 8000;

const LOOPBACK_ONLY =
  "replay only sends to this machine (localhost, *.localhost, 127.0.0.1, ::1). To deliver to a deployed endpoint, use Resend on the event page.";

export type LookupFn = (
  hostname: string,
  options: { all: true; verbatim: true },
) => Promise<Array<{ address: string; family: number }>>;

let lookupImpl: LookupFn = lookup;

/** TEST-ONLY: replace the DNS lookup (pass null to restore). */
export function __setLookupForTest(fn: LookupFn | null): void {
  lookupImpl = fn ?? lookup;
}

/**
 * Normalise `--forward-to` exactly as `listen` does, but refuse anything that
 * isn't a loopback host instead of warning about it.
 */
export function resolveReplayTarget(
  raw: string,
): { url: string } | { error: string; code: ReplayErrorCode } {
  const target = resolveForwardTarget(raw);
  if ("error" in target) return { error: target.error, code: ReplayErrorCode.INVALID_FORWARD_TO };
  const hostname = forwardHostname(target.url);
  if (!isLoopbackHost(hostname)) {
    return { error: `Refusing to send to ${hostname}: ${LOOPBACK_ONLY}`, code: ReplayErrorCode.TARGET_REFUSED };
  }
  return { url: target.url };
}

/** Expand an IPv6 address (optionally with a dotted IPv4 tail) into 8 groups. */
function ipv6Groups(address: string): number[] {
  let text = address.toLowerCase();
  const v4Tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4Tail) {
    const [a, b, c, d] = v4Tail.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4Tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const parse = (part: string) => (part ? part.split(":").map((g) => parseInt(g, 16)) : []);
  const front = parse(head);
  const back = tail === undefined ? [] : parse(tail);
  return [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back];
}

/** 127.0.0.0/8, `::1`, or an IPv4-mapped 127.x address. Hostnames are never loopback here. */
export function isLoopbackAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return address.startsWith("127.");
  if (version !== 6) return false;
  const g = ipv6Groups(address);
  const zeroPrefix = (n: number) => g.slice(0, n).every((x) => x === 0);
  if (zeroPrefix(7) && g[7] === 1) return true;
  return zeroPrefix(5) && g[5] === 0xffff && g[6]! >> 8 === 0x7f;
}

/**
 * Check the address the target will actually connect to. IP literals are
 * checked directly; `localhost` must resolve only to loopback addresses, so an
 * `/etc/hosts` entry can't redirect the payload off the machine. A
 * `*.localhost` name that the system resolver doesn't know (macOS, most Linux)
 * is accepted: Bun's fetch sends it to loopback by name. When it does resolve,
 * it must resolve to loopback like `localhost`.
 * Returns an error message, or undefined when the target is local.
 */
export async function checkLoopbackResolution(url: string): Promise<string | undefined> {
  const hostname = forwardHostname(url);
  if (isIP(hostname)) return undefined;
  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookupImpl(hostname, { all: true, verbatim: true });
  } catch (err) {
    const notFound = (err as { code?: unknown } | null)?.code === "ENOTFOUND";
    if (notFound && hostname.toLowerCase().endsWith(".localhost")) return undefined;
    return `Could not resolve ${hostname}: ${err instanceof Error ? err.message : String(err)}`;
  }
  if (addresses.length === 0) return `Could not resolve ${hostname}.`;
  const remote = addresses.find((a) => !isLoopbackAddress(a.address));
  if (remote) {
    return `Refusing to send to ${hostname}: it resolves to ${remote.address}, not this machine. Use http://127.0.0.1:<port> instead.`;
  }
  return undefined;
}

export interface ReplayResponse {
  status: number;
  durationMs: number;
  /** Set for a 3xx: where the handler tried to redirect (never followed). */
  location?: string;
}

/**
 * POST the event object (the webhook body) to the local handler and return its
 * status. Like `forward()`, any HTTP status is a response, and a handler that
 * can't be reached (or doesn't answer in time) throws. Redirects are not
 * followed, so a handler can't bounce the payload elsewhere. The handler's
 * response body is discarded.
 */
export async function sendReplay(
  url: string,
  event: Record<string, unknown>,
  opts: { timeoutMs?: number; skipVerify?: boolean } = {},
): Promise<ReplayResponse> {
  const timeoutMs = opts.timeoutMs ?? REPLAY_TIMEOUT_MS;
  const headers = new Headers({ "Content-Type": "application/json" });
  setEventTypeHeader(headers, event.event_type);
  const started = performance.now();
  let resp: Response;
  try {
    resp = await fetchLocalHandler(
      url,
      handlerRequestInit(
        { method: "POST", headers, body: JSON.stringify(event), signal: AbortSignal.timeout(timeoutMs) },
        opts.skipVerify,
      ),
    );
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    throw new Error(
      timedOut
        ? `${url} did not respond within ${timeoutMs / 1000}s.`
        : (describeForwardFailure(url, err) ?? `Unable to reach ${url}. Ensure your local server is running.`),
      { cause: err },
    );
  }
  await resp.body?.cancel();
  const durationMs = Math.round(performance.now() - started);
  const location = resp.status >= 300 && resp.status < 400 ? resp.headers.get("location") : null;
  return { status: resp.status, durationMs, ...(location ? { location } : {}) };
}

/**
 * Explain a non-2xx reply from the developer's handler: what the status means
 * for a webhook route and what to change. The status itself is already on the
 * result line, so it isn't repeated here.
 */
export function describeHandlerStatus(url: string, status: number, location?: string): string {
  const { host, pathname } = new URL(url);

  if (status >= 300 && status < 400) {
    return location
      ? `Your handler redirected to ${location}. Replay doesn't follow redirects; put the final URL in --forward-to.`
      : `Your handler asked for a redirect but gave no Location. Replay doesn't follow redirects; check the URL in --forward-to.`;
  }
  if (status === 401 || status === 403) {
    return "Your handler rejected the request as unauthenticated. Replay sends no credentials; if your handler checks webhook Basic auth, allow requests from localhost while testing.";
  }
  if (status === 404) {
    return `Your server on ${host} is running, but nothing handles ${pathname}. Check that the path in --forward-to matches your webhook route.`;
  }
  if (status === 405) {
    return `Your handler doesn't accept POST on ${pathname}. Webhooks are delivered as POST; allow POST on this route.`;
  }
  if (status === 413) {
    return "The event is larger than your server's request-body limit. Raise the JSON body size limit on this route.";
  }
  if (status >= 400 && status < 500) {
    return "Your handler rejected the event. Check your server's logs for the reason. The body is the event as it is now, so fields such as webhook_status can differ from the original delivery.";
  }
  if (status >= 500 && status < 600) {
    return "Your handler failed while processing the event. Check your server's logs for the error, fix it, and run this command again.";
  }
  return `Your handler returned ${status}.`;
}
