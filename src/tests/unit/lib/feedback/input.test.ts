import { describe, expect, it } from "bun:test";

import { isValidEmail, looksChangedByShell } from "../../../../lib/feedback/input.js";

describe("looksChangedByShell", () => {
  it.each([
    // `listen` and `Error: x` ran as commands and were replaced by nothing.
    ["when using the  command, I get ; there's also no option"],
    ["the  flag does nothing"],
    ["it fails with ."],
    ["I ran , then it hung"],
    ["output was : nothing"],
    ["ends with a gap ;"],
  ])("flags %p", (message) => {
    expect(looksChangedByShell(message)).toBe(true);
  });

  it.each([
    ["list filters are hard to find"],
    ["It broke.  Then it worked again."],
    ["Really?  Yes!  Twice."],
    ["first, second; third: done."],
    ["use the .env file"],
    ["line one\n  indented line two"],
    ["when using the `listen` command, I get `Error: x`"],
    ["costs $10, not $(echo 5)"],
  ])("leaves %p alone", (message) => {
    expect(looksChangedByShell(message)).toBe(false);
  });
});

describe("isValidEmail", () => {
  it("accepts a plain address and rejects others", () => {
    expect(isValidEmail("dev@example.com")).toBe(true);
    expect(isValidEmail("not-an-email")).toBe(false);
    expect(isValidEmail("a b@example.com")).toBe(false);
  });
});
