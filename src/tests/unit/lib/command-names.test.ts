import { describe, expect, it } from "bun:test";
import { Command } from "commander";

import { findSubcommand, normalizeCommandWords, toCommandWord } from "../../../lib/command-names.js";

/** A small tree shaped like the real one: resource → operation, a root option with a value. */
function tree(): Command {
  const root = new Command("chargebee").option("--json").option("--use-profile <profile>");
  const invoice = root.command("invoice").alias("invoice_alias");
  invoice.command("void-invoice").alias("void-an-invoice").option("-d, --data <pairs...>");
  invoice.command("list");
  root.command("item-price").alias("item_price").command("list");
  // An exact name that differs from another command only by spelling.
  const odd = root.command("odd");
  odd.command("fooBar");
  odd.command("foo-bar");
  return root;
}

describe("toCommandWord", () => {
  it("turns camelCase, snake_case and upper case into kebab-case", () => {
    expect(toCommandWord("voidInvoice")).toBe("void-invoice");
    expect(toCommandWord("void_invoice")).toBe("void-invoice");
    expect(toCommandWord("VOID_INVOICE")).toBe("void-invoice");
    expect(toCommandWord("updateForItems")).toBe("update-for-items");
    expect(toCommandWord("void-invoice")).toBe("void-invoice");
  });
});

describe("findSubcommand", () => {
  const root = tree();
  const invoice = root.commands.find((c) => c.name() === "invoice")!;

  it("matches a name or alias as typed first", () => {
    expect(findSubcommand(invoice, "void-invoice")?.name()).toBe("void-invoice");
    expect(findSubcommand(invoice, "void-an-invoice")?.name()).toBe("void-invoice");
  });

  it("matches another spelling of a name or alias", () => {
    expect(findSubcommand(invoice, "voidInvoice")?.name()).toBe("void-invoice");
    expect(findSubcommand(invoice, "void_an_invoice")?.name()).toBe("void-invoice");
  });

  it("finds nothing for a word that is not a command in any spelling", () => {
    expect(findSubcommand(invoice, "void")).toBeUndefined();
    expect(findSubcommand(invoice, "voidinvoice")).toBeUndefined();
  });

  it("prefers the exact name when two commands differ only by spelling", () => {
    const odd = root.commands.find((c) => c.name() === "odd")!;
    expect(findSubcommand(odd, "fooBar")?.name()).toBe("fooBar");
    expect(findSubcommand(odd, "foo-bar")?.name()).toBe("foo-bar");
  });
});

describe("normalizeCommandWords", () => {
  const root = tree();

  it("rewrites resource and operation words to their registered spelling", () => {
    expect(normalizeCommandWords(root, ["itemPrice", "list"])).toEqual(["item-price", "list"]);
    expect(normalizeCommandWords(root, ["invoice", "voidInvoice", "inv_1"])).toEqual(["invoice", "void-invoice", "inv_1"]);
    expect(normalizeCommandWords(root, ["invoice", "void_an_invoice"])).toEqual(["invoice", "void-an-invoice"]);
  });

  it("leaves names and aliases as typed", () => {
    expect(normalizeCommandWords(root, ["item_price", "list"])).toEqual(["item_price", "list"]);
    expect(normalizeCommandWords(root, ["invoice_alias", "void-an-invoice"])).toEqual(["invoice_alias", "void-an-invoice"]);
  });

  it("leaves ids, option values and data alone", () => {
    expect(normalizeCommandWords(root, ["invoice", "voidInvoice", "INV_Draft", "-d", "comment=voidInvoice"]))
      .toEqual(["invoice", "void-invoice", "INV_Draft", "-d", "comment=voidInvoice"]);
  });

  it("skips the value of an option that takes one", () => {
    expect(normalizeCommandWords(root, ["--use-profile", "itemPrice", "invoice", "voidInvoice"]))
      .toEqual(["--use-profile", "itemPrice", "invoice", "void-invoice"]);
    expect(normalizeCommandWords(root, ["--use-profile=prod", "--json", "itemPrice", "list"]))
      .toEqual(["--use-profile=prod", "--json", "item-price", "list"]);
  });

  it("stops at an unknown word and at --", () => {
    expect(normalizeCommandWords(root, ["invoice", "void", "voidInvoice"])).toEqual(["invoice", "void", "voidInvoice"]);
    expect(normalizeCommandWords(root, ["--", "itemPrice"])).toEqual(["--", "itemPrice"]);
    expect(normalizeCommandWords(root, ["unknownThing", "list"])).toEqual(["unknownThing", "list"]);
  });
});
