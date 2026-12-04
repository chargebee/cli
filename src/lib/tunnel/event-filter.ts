import { WebhookEventType } from "chargebee";

/**
 * Event types the bundled Chargebee SDK knows (API v2 names only — the tunnel
 * delivers only v2 payloads). The SDK can lag behind the server, so a name
 * outside this set is warned about, not rejected.
 */
const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set(Object.values(WebhookEventType));

const EVENTS_EXAMPLE = "Example: --events subscription_created,invoice_generated";

export type ParsedEventTypes =
  | { eventTypes: string[]; unknown: string[] }
  | { error: string };

/**
 * Turn the raw `--events` values (the flag is repeatable, each value
 * comma-separated) into a de-duplicated list of exact event-type names.
 * Blank entries are ignored; a flag that names no event type at all is an error.
 * `unknown` lists names the bundled SDK doesn't recognise, for a warning.
 */
export function parseEventTypes(values: readonly string[]): ParsedEventTypes {
  const eventTypes: string[] = [];
  for (const value of values) {
    for (const part of value.split(",")) {
      const name = part.trim();
      if (name && !eventTypes.includes(name)) eventTypes.push(name);
    }
  }
  if (eventTypes.length === 0) {
    return { error: `--events must name at least one event type.\n\n  ${EVENTS_EXAMPLE}` };
  }
  return { eventTypes, unknown: eventTypes.filter((name) => !KNOWN_EVENT_TYPES.has(name)) };
}

/** Warning for `--events` names the bundled SDK doesn't know; they are still applied. */
export function unknownEventTypesWarning(unknown: readonly string[]): string {
  const quoted = unknown.map((name) => `"${name}"`).join(", ");
  const subject = unknown.length === 1 ? `${quoted} is not a known event type` : `${quoted} are not known event types`;
  return (
    `--events: ${subject}. Listening for ${unknown.length === 1 ? "it" : "them"} anyway; ` +
    `check the spelling and use API v2 event names (for example subscription_created).`
  );
}

/**
 * Decides which tunnel payloads `listen` forwards, by exact `event_type`, and
 * counts the ones it skips. One instance lives for the whole run, across reconnects.
 */
export class EventTypeFilter {
  readonly eventTypes: readonly string[];
  private readonly allowed: ReadonlySet<string>;
  private skippedCount = 0;

  constructor(eventTypes: readonly string[]) {
    this.eventTypes = [...eventTypes];
    this.allowed = new Set(eventTypes);
  }

  /** True when the payload's `event_type` is one of the selected types; otherwise counts it as skipped. */
  accepts(payload: unknown): boolean {
    const eventType =
      payload !== null && typeof payload === "object"
        ? (payload as Record<string, unknown>).event_type
        : undefined;
    if (typeof eventType === "string" && this.allowed.has(eventType)) return true;
    this.skippedCount++;
    return false;
  }

  /** Payloads not forwarded because they didn't match. */
  get skipped(): number {
    return this.skippedCount;
  }
}
