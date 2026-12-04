import { describe, expect, it } from "bun:test";

import {
  EventTypeFilter,
  parseEventTypes,
  unknownEventTypesWarning,
} from "../../../../lib/tunnel/event-filter.js";

describe("parseEventTypes", () => {
  it("splits comma-separated values across repeated flags, trimming and de-duplicating", () => {
    expect(
      parseEventTypes([" subscription_created, invoice_generated ", "subscription_created,customer_created"]),
    ).toEqual({
      eventTypes: ["subscription_created", "invoice_generated", "customer_created"],
      unknown: [],
    });
  });

  it("ignores blank entries between commas", () => {
    expect(parseEventTypes(["subscription_created,,", ","])).toEqual({
      eventTypes: ["subscription_created"],
      unknown: [],
    });
  });

  it("rejects a flag that names no event type", () => {
    for (const values of [[""], [" , "], ["", ","]]) {
      const parsed = parseEventTypes(values);
      expect("error" in parsed && parsed.error).toContain("--events must name at least one event type.");
    }
  });

  it("lists names the bundled SDK doesn't know, but keeps them", () => {
    expect(parseEventTypes(["subscription_created,subscripton_changed,trial_end_reminder"])).toEqual({
      eventTypes: ["subscription_created", "subscripton_changed", "trial_end_reminder"],
      unknown: ["subscripton_changed", "trial_end_reminder"],
    });
  });

  it("treats names as exact and case-sensitive", () => {
    expect(parseEventTypes(["Subscription_Created,subscription_*"])).toEqual({
      eventTypes: ["Subscription_Created", "subscription_*"],
      unknown: ["Subscription_Created", "subscription_*"],
    });
  });
});

describe("unknownEventTypesWarning", () => {
  it("names a single unknown type", () => {
    expect(unknownEventTypesWarning(["subscripton_changed"])).toBe(
      '--events: "subscripton_changed" is not a known event type. Listening for it anyway; ' +
        "check the spelling and use API v2 event names (for example subscription_created).",
    );
  });

  it("names several unknown types", () => {
    expect(unknownEventTypesWarning(["a_b", "c_d"])).toBe(
      '--events: "a_b", "c_d" are not known event types. Listening for them anyway; ' +
        "check the spelling and use API v2 event names (for example subscription_created).",
    );
  });
});

describe("EventTypeFilter", () => {
  it("accepts payloads whose event_type is selected and counts the rest as skipped", () => {
    const filter = new EventTypeFilter(["subscription_created", "invoice_generated"]);
    expect(filter.eventTypes).toEqual(["subscription_created", "invoice_generated"]);
    expect(filter.accepts({ event_type: "subscription_created" })).toBe(true);
    expect(filter.accepts({ event_type: "invoice_generated", content: {} })).toBe(true);
    expect(filter.accepts({ event_type: "customer_created" })).toBe(false);
    expect(filter.accepts({ event_type: "subscription_created_extra" })).toBe(false);
    expect(filter.skipped).toBe(2);
  });

  it("skips payloads with no readable event_type", () => {
    const filter = new EventTypeFilter(["subscription_created"]);
    for (const payload of [null, undefined, "subscription_created", 42, {}, { event_type: 1 }]) {
      expect(filter.accepts(payload)).toBe(false);
    }
    expect(filter.skipped).toBe(6);
  });

  it("keeps its own copy of the selected types", () => {
    const types = ["subscription_created"];
    const filter = new EventTypeFilter(types);
    types.push("customer_created");
    expect(filter.eventTypes).toEqual(["subscription_created"]);
    expect(filter.accepts({ event_type: "customer_created" })).toBe(false);
  });
});
