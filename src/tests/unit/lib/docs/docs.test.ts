import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  __resetDocsMemoForTest,
  fetchOperation,
  fetchResource,
  listOperations,
  listResources,
  parseDocsPath,
  parseSitemap,
  resolveOp,
  resolveSegment,
  stripControlChars,
} from "../../../../lib/docs/index.js";
import { buildProgram } from "../../../../program.js";

/** The command tree docs names resolve through. */
const root = buildProgram("test");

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

describe("CLI command documentation lookup", () => {
  const originalFetch = globalThis.fetch;
  const prevConfig = process.env.CHARGEBEE_CONFIG_DIR;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cb-docs-identity-"));
    process.env.CHARGEBEE_CONFIG_DIR = home;
    __resetDocsMemoForTest();
    globalThis.fetch = (async (url: string) => {
      if (String(url).endsWith("sitemap.xml")) return new Response(SITEMAP);
      return new Response(`# ${url}`);
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    __resetDocsMemoForTest();
    rmSync(home, { recursive: true, force: true });
    if (prevConfig === undefined) delete process.env.CHARGEBEE_CONFIG_DIR;
    else process.env.CHARGEBEE_CONFIG_DIR = prevConfig;
  });

  it("resolves advertised kebab-case resource and action names by operation ID", async () => {
    expect(await fetchOperation(root, "item-price", "create")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/item_prices/create-an-item-price.md",
    });
    expect(await fetchOperation(root, "customer", "add-contact")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/customers/add-contacts-to-a-customer.md",
    });
  });

  it("keeps exact Docs slugs working", async () => {
    expect(await fetchOperation(root, "customer", "create-a-customer")).toMatchObject({ ok: true });
  });

  it("ignores the profile's catalog: a 1.0 profile still gets 2.0 pages", async () => {
    const sitemap = SITEMAP.replace(
      "</urlset>",
      "<url><loc>https://apidocs.chargebee.com/docs/api/alerts/list-alerts</loc></url></urlset>",
    );
    globalThis.fetch = (async (url: string) =>
      new Response(String(url).endsWith("sitemap.xml") ? sitemap : "# Doc")) as typeof fetch;
    mkdirSync(join(home, "profiles"));
    writeFileSync(join(home, "config"), "CHARGEBEE_ACTIVE_PROFILE=pc1\n");
    writeFileSync(join(home, "profiles", "pc1.json"), JSON.stringify({ product_catalog_version: "v1" }));

    expect(await fetchOperation(root, "alert", "list")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/alerts/list-alerts.md",
    });
    expect(await fetchOperation(root, "alerts", "list-alerts")).toMatchObject({ ok: true });

    writeFileSync(join(home, "profiles", "pc1.json"), JSON.stringify({ product_catalog_version: "v2" }));
    expect(await fetchOperation(root, "alert", "list")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/alerts/list-alerts.md",
    });
  });

  it("finds a known operation when Docs groups it under another resource", async () => {
    const regrouped = SITEMAP.replace(
      "/docs/api/customers/add-contacts-to-a-customer",
      "/docs/api/contacts/add-contacts-to-a-customer",
    );
    globalThis.fetch = (async (url: string) => new Response(String(url).endsWith("sitemap.xml") ? regrouped : "# Doc")) as typeof fetch;
    expect(await fetchOperation(root, "customer", "add-contact")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/contacts/add-contacts-to-a-customer.md",
    });
  });

  it("opens the same page for a command's name, operation ID and SDK spellings", async () => {
    for (const [resource, op] of [["item-price", "create"], ["itemPrice", "create"], ["item_price", "createAnItemPrice"]]) {
      expect(await fetchOperation(root, resource!, op!)).toEqual({
        ok: true,
        url: "https://apidocs.chargebee.com/docs/api/item_prices/create-an-item-price.md",
        body: "# https://apidocs.chargebee.com/docs/api/item_prices/create-an-item-price.md",
      });
    }
  });

  it("names the catalog to ask for instead of showing a neighbour's page", async () => {
    const sitemap = SITEMAP.replace("</urlset>",
      "<url><loc>https://apidocs.chargebee.com/docs/api/subscriptions/update-subscription-for-items</loc></url></urlset>");
    globalThis.fetch = (async (url: string) => new Response(String(url).endsWith("sitemap.xml") ? sitemap : `# ${url}`)) as typeof fetch;
    const wantV1 = { ok: false, reason: "other_catalog", command: "subscription update", catalog: "v1" } as const;
    expect(await fetchOperation(root, "subscription", "update")).toEqual(wantV1);
    expect(await fetchOperation(root, "subscription", "update-a-subscription")).toEqual(wantV1);
    expect(await fetchOperation(root, "subscription", "updateForItems", "v1")).toEqual({
      ok: false, reason: "other_catalog", command: "subscription update-for-items", catalog: "v2",
    });
    expect(await fetchOperation(root, "subscription", "updateForItems")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/subscriptions/update-subscription-for-items.md",
    });
  });

  it("opens 1.0 pages only when asked, whatever the profile", async () => {
    mkdirSync(join(home, "profiles"));
    writeFileSync(join(home, "config"), "CHARGEBEE_ACTIVE_PROFILE=pc1\n");
    writeFileSync(join(home, "profiles", "pc1.json"), JSON.stringify({ product_catalog_version: "v1" }));
    expect(await fetchOperation(root, "customer", "create")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/customers/create-a-customer.md",
    });
    expect(await fetchOperation(root, "customer", "create", "v1")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/v2/pcv-1/customers/create-a-customer.md",
    });
    expect(await fetchOperation(root, "subscription", "update-a-subscription", "v1")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/v2/pcv-1/subscriptions/update-a-subscription.md",
    });
    // An unknown name isn't matched against 2.0 pages for a 1.0 lookup.
    expect(await fetchOperation(root, "customer", "add-contacts", "v1")).toMatchObject({ ok: false, reason: "not_found" });
  });

  it("opens a 2.0 page the sitemap leaves out at its own URL", async () => {
    expect(await fetchOperation(root, "usage", "pdf")).toMatchObject({
      ok: true,
      url: "https://apidocs.chargebee.com/docs/api/usages/retrieve-usages-for-an-invoice-as-pdf.md",
    });
  });

  it("says a known operation has no page instead of matching another one", async () => {
    globalThis.fetch = (async (url: string) =>
      String(url).endsWith("sitemap.xml") ? new Response(SITEMAP) : new Response("missing", { status: 404 })) as typeof fetch;
    expect(await fetchOperation(root, "usage", "create")).toEqual({ ok: false, reason: "no_page", command: "usage create" });
    expect(await fetchOperation(root, "plan", "create", "v1")).toEqual({ ok: false, reason: "no_page", command: "plan create" });
  });

  it("reports offline, not a missing page, when a 1.0 page can't be fetched", async () => {
    globalThis.fetch = (async (url: string) => {
      if (String(url).endsWith("sitemap.xml")) return new Response(SITEMAP);
      throw new Error("network down");
    }) as unknown as typeof fetch;
    expect(await fetchOperation(root, "plan", "create", "v1")).toEqual({ ok: false, reason: "offline" });
    expect(await fetchResource(root, "plan", "v1")).toEqual({ ok: false, reason: "offline" });
  });

  it("names the page it picked for a name the CLI doesn't know", async () => {
    expect(await fetchOperation(root, "customer", "add-contacts")).toMatchObject({
      ok: true,
      matched: "add-contacts-to-a-customer",
      url: "https://apidocs.chargebee.com/docs/api/customers/add-contacts-to-a-customer.md",
    });
    const exact = await fetchOperation(root, "customer", "list-customers");
    expect(exact.ok && exact.matched).toBeUndefined();
  });

  it("opens the overview of a resource the sitemap has no pages for", async () => {
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      if (href.endsWith("sitemap.xml")) return new Response(SITEMAP);
      if (["/docs/api/usages.md", "/v2/pcv-1/plans.md", "/item_prices.md"].some((p) => href.endsWith(p))) return new Response(`# ${href}`);
      return new Response("missing", { status: 404 });
    }) as typeof fetch;
    expect(await fetchResource(root, "usage")).toMatchObject({ ok: true, url: "https://apidocs.chargebee.com/docs/api/usages.md" });
    expect(await fetchResource(root, "plan")).toEqual({ ok: false, reason: "other_catalog", command: "plan", catalog: "v1" });
    expect(await fetchResource(root, "plan", "v1")).toMatchObject({ ok: true, url: "https://apidocs.chargebee.com/docs/api/v2/pcv-1/plans.md" });
    expect(await fetchResource(root, "addon", "v1")).toEqual({ ok: false, reason: "no_page", command: "addon" });
    expect(await listOperations(root, "plan", "v1")).toContain("create");
    expect(await listOperations(root, "customer", "v1")).toContain("create");
    expect(await listOperations(root, "customer", "v1")).not.toContain("create-a-customer");
    expect(await fetchResource(root, "nope")).toEqual({ ok: false, reason: "not_found" });
    expect(await fetchResource(root, "itemPrice")).toMatchObject({ ok: true, url: "https://apidocs.chargebee.com/docs/api/item_prices.md" });
    expect(await listOperations(root, "usage")).toEqual(["create", "delete", "list", "pdf", "retrieve"]);
    expect(await fetchOperation(root, "usage", "teleport")).toMatchObject({ ok: false, reason: "not_found", operations: ["create", "delete", "list", "pdf", "retrieve"] });
  });

  it("reports an ambiguous operation ID instead of choosing a page", async () => {
    const duplicate = SITEMAP.replace("</urlset>",
      "<url><loc>https://apidocs.chargebee.com/docs/api/other/add-contacts-to-a-customer</loc></url></urlset>");
    globalThis.fetch = (async (url: string) => new Response(String(url).endsWith("sitemap.xml") ? duplicate : "# Doc")) as typeof fetch;
    expect(await fetchOperation(root, "customer", "add-contact")).toMatchObject({
      ok: false,
      reason: "ambiguous",
      matches: [
        "/docs/api/customers/add-contacts-to-a-customer",
        "/docs/api/other/add-contacts-to-a-customer",
      ],
    });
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

describe("docs fetcher hardening (stubbed fetch)", () => {
  const originalFetch = globalThis.fetch;
  const prevHome = process.env.HOME;
  const prevDocsHost = process.env.CB_API_DOCS_HOST;
  const prevConfig = process.env.CHARGEBEE_CONFIG_DIR;
  let home: string;

  const SITEMAP_XML = `<urlset><url><loc>https://apidocs.chargebee.com/docs/api/customers/create-a-customer</loc></url></urlset>`;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cb-docs-hardening-"));
    process.env.HOME = home;
    __resetDocsMemoForTest();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    __resetDocsMemoForTest();
    rmSync(home, { recursive: true, force: true });
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevDocsHost === undefined) delete process.env.CB_API_DOCS_HOST;
    else process.env.CB_API_DOCS_HOST = prevDocsHost;
    if (prevConfig === undefined) delete process.env.CHARGEBEE_CONFIG_DIR;
    else process.env.CHARGEBEE_CONFIG_DIR = prevConfig;
  });

  it("rejects a response whose declared Content-Length exceeds the cap", async () => {
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes("sitemap.xml")) return new Response(SITEMAP_XML, { status: 200 });
      return new Response("small body", {
        status: 200,
        headers: { "content-length": String(6 * 1024 * 1024) },
      });
    }) as unknown as typeof fetch;

    const res = await fetchResource(root, "customer");
    expect(res.ok).toBe(false);
  });

  it("rejects a streamed response whose actual body exceeds the cap", async () => {
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes("sitemap.xml")) return new Response(SITEMAP_XML, { status: 200 });
      return new Response("x".repeat(6 * 1024 * 1024), { status: 200 });
    }) as unknown as typeof fetch;

    const res = await fetchResource(root, "customer");
    expect(res.ok).toBe(false);
  });

  it("accepts a response under the cap", async () => {
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes("sitemap.xml")) return new Response(SITEMAP_XML, { status: 200 });
      return new Response("# small doc\n", { status: 200 });
    }) as unknown as typeof fetch;

    const res = await fetchResource(root, "customer");
    expect(res.ok).toBe(true);
  });

  it("rejects CB_API_DOCS_HOST with a plain http:// non-local host, without making a network call", async () => {
    process.env.CB_API_DOCS_HOST = "http://evil.example.com";
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;

    await expect(listResources()).rejects.toThrow(/https/i);
    expect(called).toBe(false);
  });

  it("allows CB_API_DOCS_HOST over plain http:// for localhost", async () => {
    process.env.CB_API_DOCS_HOST = "http://localhost:4000";
    globalThis.fetch = (async (url: string) => {
      expect(String(url)).toContain("http://localhost:4000");
      return new Response(
        `<urlset><url><loc>http://localhost:4000/docs/api/customers/create-a-customer</loc></url></urlset>`,
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const resources = await listResources();
    expect(resources).toContain("customers");
  });

  it("allows CB_API_DOCS_HOST over plain http:// for 127.0.0.1", async () => {
    process.env.CB_API_DOCS_HOST = "http://127.0.0.1:4000";
    globalThis.fetch = (async (url: string) => {
      expect(String(url)).toContain("http://127.0.0.1:4000");
      return new Response(
        `<urlset><url><loc>http://127.0.0.1:4000/docs/api/customers/create-a-customer</loc></url></urlset>`,
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const resources = await listResources();
    expect(resources).toContain("customers");
  });

  it("rejects a CB_API_DOCS_HOST that is not a URL", async () => {
    process.env.CB_API_DOCS_HOST = "not a url";
    await expect(listResources()).rejects.toThrow(/Invalid CB_API_DOCS_HOST/);
  });

  it("fetchOperation returns not_found for an unknown resource and lists ops for an unknown op", async () => {
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes("sitemap.xml")) return new Response(SITEMAP_XML, { status: 200 });
      return new Response("# doc\n", { status: 200 });
    }) as unknown as typeof fetch;
    const missingRes = await fetchOperation(root, "nope", "create");
    expect(missingRes).toEqual({ ok: false, reason: "not_found" });
    const missingOp = await fetchOperation(root, "customer", "teleport");
    expect(missingOp).toMatchObject({ ok: false, reason: "not_found" });
    if (!missingOp.ok && missingOp.reason === "not_found") {
      expect(missingOp.operations).toContain("create-a-customer");
    }
    expect(await listOperations(root, "nope")).toEqual([]);
  });

  it("serves a fresh sitemap cache without fetching", async () => {
    const cfg = join(home, "cfg");
    process.env.CHARGEBEE_CONFIG_DIR = cfg;
    mkdirSync(join(cfg, "docs-cache"), { recursive: true });
    writeFileSync(
      join(cfg, "docs-cache", "sitemap.json"),
      JSON.stringify({ customers: { "create-a-customer": "/docs/api/customers/create-a-customer" } }),
    );
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response("nope", { status: 500 });
    }) as unknown as typeof fetch;
    expect(await listResources()).toEqual(["customers"]);
    expect(fetched).toBe(false);
  });
});
