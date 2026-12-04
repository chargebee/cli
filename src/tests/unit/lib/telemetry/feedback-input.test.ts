import { describe, expect, it } from "bun:test";

import {
  recordFeedbackInput,
  recordFeedbackWarning,
  takeFeedbackInput,
} from "../../../../lib/telemetry/feedback-input.js";

describe("feedback input slot", () => {
  it("is empty by default", () => {
    takeFeedbackInput();
    expect(takeFeedbackInput()).toEqual({ input: undefined, warned: false });
  });

  it("returns the recorded mode and warning once, then clears", () => {
    recordFeedbackInput("arg");
    recordFeedbackInput("stdin");
    recordFeedbackWarning();
    expect(takeFeedbackInput()).toEqual({ input: "stdin", warned: true });
    expect(takeFeedbackInput()).toEqual({ input: undefined, warned: false });
  });
});
