import { describe, expect, it } from "bun:test";
import {
  parseDocsPath,
  parseSitemap,
  resolveOp,
  resolveSegment,
  stripControlChars,
} from "../../../../lib/docs/index.js";

const SITEMAP = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://apidocs.chargebee.com/docs/api/customers</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/api/customers/create-a-customer</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/api/customers/list-customers</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/api/customers/change-billing-date</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/api/customers/add-contacts-to-a-customer</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/api/item_prices/create-an-item-price</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/api/item_prices/retrieve-an-item-price</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/api/hosted_pages/checkout-charge-items-and-one-time-charges</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/api/v1/customers/create-a-customer</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/api/v2/pcv-1/customers/list-customers</loc></url>
  <url><loc>https://apidocs.chargebee.com/docs/getting-started</loc></url>
</urlset>`;

describe("parseSitemap", () => {
  const idx = parseSitemap(SITEMAP);

  it("groups operation pages under their resource segment", () => {
    expect([...idx.resources.keys()].sort()).toEqual([
      "customers",
      "hosted_pages",
      "item_prices",
    ]);
    expect(idx.resources.get("customers")!.size).toBe(4);
  });

  it("ignores landing pages and non-api urls", () => {
    // /docs/api/customers (no op) and /docs/getting-started are excluded
    expect(idx.resources.get("customers")!.has("")).toBe(false);
  });

  it("skips versioned/legacy trees (v1, v2/pcv-1)", () => {
    // /docs/api/v1/... and /docs/api/v2/... must not create bogus resources
    expect(idx.resources.has("v1")).toBe(false);
    expect(idx.resources.has("v2")).toBe(false);
  });

  it("stores the full path for each op", () => {
    expect(idx.resources.get("customers")!.get("create-a-customer")).toBe(
      "/docs/api/customers/create-a-customer"
    );
  });
});

describe("resolveSegment", () => {
  const idx = parseSitemap(SITEMAP);

  it("maps singular CLI names to the plural sitemap segment", () => {
    expect(resolveSegment(idx, "customer")).toBe("customers");
    expect(resolveSegment(idx, "item_price")).toBe("item_prices");
    expect(resolveSegment(idx, "item-price")).toBe("item_prices");
  });

  it("accepts the exact segment too", () => {
    expect(resolveSegment(idx, "customers")).toBe("customers");
  });

  it("returns null for unknown resources", () => {
    expect(resolveSegment(idx, "nonexistent")).toBeNull();
  });
});

describe("parseDocsPath", () => {
  it("splits a page path into resource and operation", () => {
    expect(parseDocsPath("subscriptions/subscription-object")).toEqual({ resource: "subscriptions", operation: "subscription-object" });
    expect(parseDocsPath("events/webhook/payment_refunded")).toEqual({ resource: "events", operation: "webhook/payment_refunded" });
    expect(parseDocsPath("customers/")).toEqual({ resource: "customers" });
  });

  it("accepts docs paths and URLs, and reads a 1.0 path as the 1.0 catalog", () => {
    expect(parseDocsPath("https://apidocs.chargebee.com/docs/api/invoices/void-an-invoice.md#returns")).toEqual({
      resource: "invoices",
      operation: "void-an-invoice",
    });
    expect(parseDocsPath("/docs/api/v2/pcv-1/plans/create-a-plan")).toEqual({ resource: "plans", operation: "create-a-plan", catalog: "v1" });
  });
});

describe("resolveOp", () => {
  const ops = parseSitemap(SITEMAP).resources.get("customers")!;

  it("resolves common SDK names via kebab-prefix", () => {
    expect(resolveOp(ops, "create")).toBe("create-a-customer");
    expect(resolveOp(ops, "list")).toBe("list-customers");
  });

  it("resolves camelCase SDK names to kebab slugs", () => {
    expect(resolveOp(ops, "changeBillingDate")).toBe("change-billing-date");
  });

  it("accepts an exact doc slug", () => {
    expect(resolveOp(ops, "create-a-customer")).toBe("create-a-customer");
  });

  it("resolves non-prefix SDK names via unique token-subset", () => {
    const hp = parseSitemap(SITEMAP).resources.get("hosted_pages")!;
    // tokens {checkout,one,time,items} ⊆ {checkout,charge,items,one,time,charges}
    expect(resolveOp(hp, "checkoutOneTimeForItems")).toBe(
      "checkout-charge-items-and-one-time-charges"
    );
  });

  it("returns null when nothing matches", () => {
    expect(resolveOp(ops, "teleport")).toBeNull();
  });
});

describe("stripControlChars", () => {
  it("removes ESC and other C0 control bytes", () => {
    const withAnsi = "\x1b[31mred\x1b[0m text\x07bell";
    expect(stripControlChars(withAnsi)).toBe("[31mred[0m textbell");
  });

  it("removes C1 control bytes", () => {
    expect(stripControlChars("a\u0090b\u009fc")).toBe("abc");
  });

  it("keeps newline, tab, and carriage return", () => {
    const text = "line1\nline2\tindented\r\n";
    expect(stripControlChars(text)).toBe(text);
  });
});
