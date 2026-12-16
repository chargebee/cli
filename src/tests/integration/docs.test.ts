import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { __resetDocsMemoForTest } from "../../lib/docs/index.js";
import { REPORT_HINT } from "../../lib/feedback/hint.js";
import { runCli } from "../../lib/test-support/_helpers.js";

const SITEMAP = `<?xml version="1.0"?>
<urlset>
  <loc>https://apidocs.chargebee.com/docs/api/customers/create-a-customer</loc>
  <loc>https://apidocs.chargebee.com/docs/api/customers/list-customers</loc>
  <loc>https://apidocs.chargebee.com/docs/api/customers/add-contacts-to-a-customer</loc>
  <loc>https://apidocs.chargebee.com/docs/api/item_prices/create-an-item-price</loc>
</urlset>
`;

describe("docs command (mocked fetch)", () => {
  const prevHome = process.env.HOME;
  const prevConfig = process.env.CHARGEBEE_CONFIG_DIR;
  const prevCwd = process.cwd();
  // Where agents keep global skills; an old copy there would swap the feedback hint for a refresh hint.
  const skillEnv = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"] as const;
  const prevSkillEnv = Object.fromEntries(skillEnv.map((key) => [key, process.env[key]]));
  const originalFetch = globalThis.fetch;
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cb-docs-home-"));
    process.env.HOME = home;
    process.env.CHARGEBEE_CONFIG_DIR = join(home, "cfg");
    for (const key of skillEnv) delete process.env[key];
    process.chdir(home); // and no project copy from the checkout
    __resetDocsMemoForTest();
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      if (href.includes("sitemap.xml"))
        return new Response(SITEMAP, { status: 200 });
      if (href.endsWith(".md")) {
        return new Response(`# Doc for ${href}\n`, { status: 200 });
      }
      return new Response("missing", { status: 404 });
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    __resetDocsMemoForTest();
    process.chdir(prevCwd);
    rmSync(home, { recursive: true, force: true });
    for (const key of skillEnv) {
      if (prevSkillEnv[key] === undefined) delete process.env[key];
      else process.env[key] = prevSkillEnv[key];
    }
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevConfig === undefined) delete process.env.CHARGEBEE_CONFIG_DIR;
    else process.env.CHARGEBEE_CONFIG_DIR = prevConfig;
  });

  it("lists resources when called with no args", async () => {
    const { stdout, exitCode } = await runCli(["docs"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("customers");
    expect(stdout).toContain("Usage: chargebee docs");
  });

  it("prints a resource overview and operations", async () => {
    const { stdout, exitCode } = await runCli(["docs", "customer"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Doc for");
    expect(stdout).toContain("create-a-customer");
    expect(stdout).toContain("Source:");
  });

  it("prints an operation page", async () => {
    const { stdout, exitCode } = await runCli(["docs", "customer", "create"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("Doc for");
    expect(stdout).toContain("Source:");
  });

  it("opens pages named differently from the generated CLI commands", async () => {
    const item = await runCli(["docs", "item-price", "create"]);
    expect(item.exitCode).toBe(0);
    expect(item.stdout).toContain("item_prices/create-an-item-price.md");

    const customer = await runCli(["docs", "customer", "add-contact"]);
    expect(customer.exitCode).toBe(0);
    expect(customer.stdout).toContain("customers/add-contacts-to-a-customer.md");
  });

  it("points at --help and --code-sample when a known operation has no page", async () => {
    globalThis.fetch = (async (url: string) =>
      String(url).includes("sitemap.xml") ? new Response(SITEMAP) : new Response("missing", { status: 404 })) as unknown as typeof fetch;
    const { exitCode, stdout, stderr } = await runCli(["docs", "usage", "create"]);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain(`The docs have no page for "usage create". Run 'chargebee usage create --help'`);
    expect(stderr).toContain("--code-sample <language>");
    expect(stderr).toContain(REPORT_HINT);
  });

  it("names --pc-version v1 for a Product Catalog 1.0 operation, and checks the value", async () => {
    const pc1 = await runCli(["docs", "subscription", "update-a-subscription"]);
    expect(pc1.exitCode).toBe(1);
    expect(pc1.stdout).toBe("");
    expect(pc1.stderr).toContain(`"subscription update" is in Product Catalog 1.0 only. Run 'chargebee docs subscription update --pc-version v1'.`);

    const page = await runCli(["docs", "subscription", "update", "--pc-version", "v1"]);
    expect(page.exitCode).toBe(0);
    expect(page.stdout).toContain("/docs/api/v2/pcv-1/subscriptions/update-a-subscription.md");

    const bad = await runCli(["docs", "customer", "create", "--pc-version", "1"]);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toContain(`--pc-version must be v1 or v2, not "1"`);
  });

  it("opens a page typed as a path or pasted as a docs link", async () => {
    const path = await runCli(["docs", "customers/create-a-customer"]);
    expect(path.exitCode).toBe(0);
    expect(path.stdout).toContain("/docs/api/customers/create-a-customer.md");

    const link = await runCli(["docs", "https://apidocs.chargebee.com/docs/api/customers/list-customers.md", "--json"]);
    expect(JSON.parse(link.stdout)).toMatchObject({ resource: "customers", operation: "list-customers" });

    const pc1 = await runCli(["docs", "/docs/api/v2/pcv-1/subscriptions/update-a-subscription"]);
    expect(pc1.exitCode).toBe(0);
    expect(pc1.stdout).toContain("/docs/api/v2/pcv-1/subscriptions/update-a-subscription.md");

    const plan = await runCli(["docs", "https://apidocs.chargebee.com/docs/api/v2/pcv-1/plans/create-a-plan"]);
    expect(plan.exitCode).toBe(0);
    expect(plan.stdout).toContain("/docs/api/v2/pcv-1/plans/create-a-plan.md");

    const overview = await runCli(["docs", "customers/"]);
    expect(overview.exitCode).toBe(0);
    expect(overview.stdout).toContain("Operations (");
  });

  it("says which page it picked for a name the CLI doesn't know", async () => {
    const text = await runCli(["docs", "customer", "add-contacts"]);
    expect(text.exitCode).toBe(0);
    expect(text.stderr).toContain(`No operation "add-contacts"; showing the closest page, "add-contacts-to-a-customer".`);
    expect(text.stdout).toContain("customers/add-contacts-to-a-customer.md");

    const json = await runCli(["docs", "customer", "add-contacts", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ operation: "add-contacts", matched: "add-contacts-to-a-customer" });

    const exact = await runCli(["docs", "customer", "list"]);
    expect(exact.stderr).not.toContain("closest page");
  });

  it("strips control characters from printed pages but caches the raw body", async () => {
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      if (href.includes("sitemap.xml")) return new Response(SITEMAP, { status: 200 });
      return new Response("# Doc\x1b[31m red\x1b[0m\x07\n", { status: 200 });
    }) as unknown as typeof fetch;
    const { stdout, exitCode } = await runCli(["docs", "customer"]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain("# Doc[31m red[0m");
    expect(stdout).not.toContain("\x1b");
    const cached = readFileSync(
      join(home, "cfg", "docs-cache", "_docs_api_customers.md"),
      "utf-8",
    );
    expect(cached).toContain("\x1b[31m");
  });

  it("caches under CHARGEBEE_CONFIG_DIR, not a hardcoded ~/.chargebee/cli, and creates it 0700", async () => {
    const { exitCode } = await runCli(["docs", "customer"]);
    expect(exitCode).toBe(0);
    const cacheDir = join(home, "cfg", "docs-cache");
    expect(existsSync(join(cacheDir, "sitemap.json"))).toBe(true);
    expect(existsSync(join(home, ".chargebee"))).toBe(false);
    if (process.platform !== "win32") {
      expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    }
  });

  it("errors on an unknown resource and unknown operation, and invites a report", async () => {
    const unknownRes = await runCli(["docs", "no-such-resource"]);
    expect(unknownRes.exitCode).toBe(1);
    expect(unknownRes.stderr).toContain("Unknown resource");
    expect(unknownRes.stderr).toContain(REPORT_HINT);
    const unknownOp = await runCli(["docs", "customer", "no-such-op"]);
    expect(unknownOp.exitCode).toBe(1);
    expect(unknownOp.stderr).toContain("Unknown operation");
    expect(unknownOp.stderr).toContain(REPORT_HINT);
  });

  it("errors on an unknown resource even when an operation is given", async () => {
    const { exitCode, stderr } = await runCli(["docs", "no-such-resource", "create"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Unknown resource");
  });

  it("errors when an operation page is unreachable with a warm sitemap", async () => {
    globalThis.fetch = (async (url: string) => {
      const href = String(url);
      if (href.includes("sitemap.xml")) return new Response(SITEMAP, { status: 200 });
      if (href.includes("create-a-customer")) throw new Error("offline");
      if (href.endsWith(".md")) return new Response("# Doc\n", { status: 200 });
      return new Response("missing", { status: 404 });
    }) as unknown as typeof fetch;
    const { exitCode, stderr } = await runCli(["docs", "customer", "create"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Could not reach apidocs.chargebee.com");
    expect(stderr).not.toContain(REPORT_HINT); // a network problem, not a missing page
  });

  it("errors when offline with a cold cache", async () => {
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    __resetDocsMemoForTest();
    const { exitCode, stderr } = await runCli(["docs"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("Could not reach apidocs.chargebee.com");
    expect(stderr).not.toContain(REPORT_HINT); // a network problem, not a missing page
  });
});
