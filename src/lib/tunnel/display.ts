import { diagnostic, isJsonMode, streamRecord } from "../output.js";
/** Terminal output for the webhook tunnel. Stripe-style: one ready line, then event rows. */

/** C0 and C1 control characters (including DEL), stripped before an event type is printed. */
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;
const MAX_EVENT_TYPE_LEN = 64;
const PROGRESS_FRAMES = [".  ", ".. ", "..."] as const;
const PROGRESS_INTERVAL_MS = 400;

let progressTimer: ReturnType<typeof setInterval> | undefined;
let progressActive = false;
let progressInteractive = false;
let progressFrame = 0;
let progressMessage = "";

function writeDiagnostic(message: string): void {
  process.stderr.write(`> ${message}\n`);
}

function renderProgress(overwrite: boolean): void {
  const line = `> ${progressMessage}${PROGRESS_FRAMES[progressFrame]}`;
  // After a previous diagnostic that ended in `\n`, the first paint must not
  // use `\r` — that would rewrite the line above. Later frames stay on this one.
  process.stderr.write(overwrite ? `\r${line}` : line);
  progressFrame = (progressFrame + 1) % PROGRESS_FRAMES.length;
}

/** Show that connection setup is in progress without polluting stdout event output. */
export function startProgress(message = "Initiating webhook tunnel"): void {
  if (progressActive) return;

  progressActive = true;
  if (streamRecord("connecting", { message })) return;
  progressMessage = message;
  progressFrame = 0;
  progressInteractive = Boolean(process.stderr.isTTY);
  if (!progressInteractive) {
    writeDiagnostic(`${message}...`);
    return;
  }

  renderProgress(false);
  progressTimer = setInterval(() => renderProgress(true), PROGRESS_INTERVAL_MS);
  progressTimer.unref?.();
}

/** Clear a TTY progress line. Safe to call repeatedly and before any diagnostic output. */
export function stopProgress(): void {
  if (progressTimer) clearInterval(progressTimer);
  progressTimer = undefined;
  if (progressInteractive) process.stderr.write("\r\x1B[2K");
  progressActive = false;
  progressInteractive = false;
  progressMessage = "";
}

/**
 * Call on Ctrl+C. The terminal echoes `^C` at the cursor without a newline, so
 * whatever listen prints next (the skip summary, a shutdown message) would land
 * on that line. A running progress line is cleared instead, `^C` with it.
 * JSON mode writes nothing: its streams carry one JSON record per line.
 */
export function interrupted(): void {
  if (progressInteractive) {
    stopProgress();
    return;
  }
  if (isJsonMode()) return;
  if (process.stderr.isTTY) process.stderr.write("\n");
  else if (process.stdout.isTTY) process.stdout.write("\n");
}

function timestamp(): string {
  return new Date().toISOString().replace("T", " ").slice(0, 19);
}

/**
 * Make an untrusted `event_type` (it comes from the relay, not validated input)
 * safe to print: strip control characters (so it can't rewrite the terminal
 * line or inject escape sequences) and cap its length.
 */
export function sanitizeEventType(eventType: string): string {
  const stripped = eventType.replace(CONTROL_CHARS_RE, "");
  return stripped.length > MAX_EVENT_TYPE_LEN ? stripped.slice(0, MAX_EVENT_TYPE_LEN) : stripped;
}

/** `eventTypes` is the `--events` selection; absent means every event is forwarded. */
export function ready(forwardTo: string, eventTypes?: readonly string[]): void {
  stopProgress();
  if (streamRecord("ready", eventTypes ? { forward_to: forwardTo, event_types: eventTypes } : { forward_to: forwardTo })) return;
  const what = eventTypes ? eventTypes.map(sanitizeEventType).join(", ") : "events";
  console.log(`> Ready! Forwarding ${what} to ${forwardTo} (^C to quit)`);
}

/**
 * Close the run. With `--events`, report how many events were left out, so an
 * empty output can be told apart from no events arriving at all.
 */
export function stopped(skippedEvents?: number): void {
  if (streamRecord("stopped", skippedEvents === undefined ? {} : { skipped_events: skippedEvents })) return;
  if (skippedEvents) {
    const noun = skippedEvents === 1 ? "event" : "events";
    console.log(`> Skipped ${skippedEvents} ${noun} not selected by --events`);
  }
}

const MAX_LOCATION_LEN = 200;

/** A `Location` header comes from the local server: strip control characters and cap it before printing. */
function sanitizeLocation(location: string): string {
  const stripped = location.replace(CONTROL_CHARS_RE, "");
  return stripped.length > MAX_LOCATION_LEN ? `${stripped.slice(0, MAX_LOCATION_LEN)}…` : stripped;
}

/**
 * One line per event that reached the local server: the HTTP status it replied
 * with, marked when it is not a 2xx so a failing handler stands out from successes.
 * A redirect is never followed; `location` (when the server sent one) says where it pointed.
 */
export function event(eventType: string, status: number, location?: string): void {
  stopProgress();
  const safeLocation = location ? sanitizeLocation(location) : undefined;
  const record = { event_type: sanitizeEventType(eventType), http_status: status };
  if (streamRecord("forward_result", safeLocation ? { ...record, location: safeLocation } : record)) return;
  const marker =
    status >= 200 && status < 300
      ? ""
      : safeLocation
        ? ` (redirect to ${safeLocation} not followed; put the final URL in --forward-to)`
        : " (non-2xx)";
  console.log(`${timestamp()}   ${sanitizeEventType(eventType)} → ${status}${marker}`);
}

/** One line per event whose forward never reached the local server. */
export function eventFailed(eventType: string, reason: string): void {
  stopProgress();
  if (streamRecord("forward_failed", { event_type: sanitizeEventType(eventType), message: reason })) return;
  console.log(`${timestamp()}   ${sanitizeEventType(eventType)} → failed: ${reason}`);
}

export function warn(msg: string): void {
  stopProgress();
  if (streamRecord("warning", { message: msg }, true)) return;
  writeDiagnostic(msg);
}

export function error(msg: string): void {
  stopProgress();
  if (isJsonMode()) { diagnostic(msg); return; }
  writeDiagnostic(msg);
}
