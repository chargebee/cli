import { describe, expect, it } from "bun:test";

import { matchName, toCommandWord } from "../../../lib/command-names.js";

describe("toCommandWord", () => {
  it("turns camelCase, snake_case and upper case into kebab-case", () => {
    expect(toCommandWord("voidInvoice")).toBe("void-invoice");
    expect(toCommandWord("void_invoice")).toBe("void-invoice");
    expect(toCommandWord("VOID_INVOICE")).toBe("void-invoice");
    expect(toCommandWord("updateForItems")).toBe("update-for-items");
    expect(toCommandWord("void-invoice")).toBe("void-invoice");
  });
});

describe("matchName", () => {
  const names = new Map([["void-invoice", "void"], ["fooBar", "exact"]]);
  const lookup = (name: string) => names.get(name);

  it("tries the name as typed, then its kebab-case spelling", () => {
    expect(matchName("void-invoice", lookup)).toBe("void");
    expect(matchName("voidInvoice", lookup)).toBe("void");
    expect(matchName("fooBar", lookup)).toBe("exact");
  });

  it("finds nothing when neither spelling is known", () => {
    expect(matchName("void", lookup)).toBeUndefined();
    expect(matchName("voidinvoice", lookup)).toBeUndefined();
  });
});
