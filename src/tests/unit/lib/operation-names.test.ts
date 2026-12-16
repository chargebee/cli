import { describe, expect, it } from "bun:test";
import { buildProgram } from "../../../program.js";
import { apiOperations, resolveApiOperation, resolveApiResource } from "../../../lib/operation-names.js";

const root = buildProgram("test");

describe("resolveApiResource", () => {
  it("accepts the CLI name and its SDK spellings", () => {
    for (const name of ["item-price", "itemPrice", "item_price"]) expect(resolveApiResource(root, name)).toBe("item-price");
  });

  it("returns undefined for a name that is no API resource", () => {
    expect(resolveApiResource(root, "nope")).toBeUndefined();
    expect(resolveApiResource(root, "docs")).toBeUndefined();
    expect(resolveApiResource(root, "constructor")).toBeUndefined();
  });
});

describe("resolveApiOperation", () => {
  it("resolves a command name, its operation ID and SDK spellings to the same operation", () => {
    const want = { resource: "invoice", command: "void-invoice", ids: { v1: "void_an_invoice", v2: "void_an_invoice" } };
    for (const op of ["void-invoice", "voidInvoice", "void_invoice", "void-an-invoice", "void_an_invoice"]) {
      expect(resolveApiOperation(root, "invoice", op)).toEqual(want);
    }
  });

  it("resolves a published old name through the command's alias", () => {
    expect(resolveApiOperation(root, "alert", "application_alerts-for-subscription")?.command).toBe("application-alerts-for-subscription");
  });

  it("keeps a Product Catalog 1.0 operation apart from its 2.0 neighbour", () => {
    expect(resolveApiOperation(root, "subscription", "update-a-subscription")).toEqual({
      resource: "subscription",
      command: "update",
      ids: { v1: "update_a_subscription", v2: "" },
    });
    expect(resolveApiOperation(root, "subscription", "updateForItems")?.command).toBe("update-for-items");
  });

  it("never guesses: a prefix, an unknown name or a built-in subcommand returns undefined", () => {
    expect(resolveApiOperation(root, "invoice", "void")).toBeUndefined();
    expect(resolveApiOperation(root, "invoice", "voidinvoice")).toBeUndefined();
    expect(resolveApiOperation(root, "nope", "create")).toBeUndefined();
    expect(resolveApiOperation(root, "event", "replay")).toBeUndefined();
  });
});

describe("apiOperations", () => {
  it("lists registered names, sorted, with their operation IDs", () => {
    expect(apiOperations("usage").map(({ command }) => command)).toEqual(["create", "delete", "list", "pdf", "retrieve"]);
    expect(apiOperations("usage")[0]).toEqual({ command: "create", ids: { v1: "", v2: "create_a_usage" } });
    expect(apiOperations("nope")).toEqual([]);
  });
});
