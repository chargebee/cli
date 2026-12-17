import { join } from "node:path";
import { readFile, stat } from "node:fs/promises";
import { configDir } from "../config/store.js";
import type { Command } from "commander";
import { apiOperations, resolveApiOperation, resolveApiResource, type OperationIdentity } from "../operation-names.js";

const DEFAULT_HOST = "https://apidocs.chargebee.com";
const API_PREFIX = "/docs/api";

let cachedHost: string | null = null;

/**
 * Resolve the docs host, validating `CB_API_DOCS_HOST` when set: only
 * `https://` is allowed, unless the hostname is `localhost` or `127.0.0.1`
 * for local testing, so this can never be pointed at a plaintext origin.
 */
function resolveHost(): string {
  if (cachedHost !== null) return cachedHost;

  const raw = process.env.CB_API_DOCS_HOST;
  if (!raw) {
    cachedHost = DEFAULT_HOST;
    return cachedHost;
  }

  const trimmed = raw.replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid CB_API_DOCS_HOST: ${raw}`);
  }
  const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !isLocal) {
    throw new Error(
      `CB_API_DOCS_HOST must use https:// (http:// is only allowed for localhost/127.0.0.1): ${raw}`,
    );
  }
  cachedHost = trimmed;
  return cachedHost;
}

/** Honours `CHARGEBEE_CONFIG_DIR` like every other writer under the config dir. */
function cacheDir(): string {
  return join(configDir(), "docs-cache");
}
function sitemapCache(): string {
  return join(cacheDir(), "sitemap.json");
}
const TTL_MS = 24 * 60 * 60 * 1000; // 24h
const FETCH_TIMEOUT_MS = 15_000;
/** Hard cap on a fetched doc/sitemap body; larger responses are rejected. */
const MAX_DOC_BYTES = 5 * 1024 * 1024; // 5 MB

/** Parsed sitemap: resource segment → its operation pages (rest-path → full path). */
interface SitemapIndex {
  /** plural resource segment (e.g. "customers") → Map<opRest, fullPath> */
  resources: Map<string, Map<string, string>>;
}

export type DocResult =
  /** `matched`: the page picked for a name the CLI doesn't know (a guess, said out loud). */
  | { ok: true; url: string; body: string; matched?: string }
  | { ok: false; reason: "offline" | "not_found" | "ambiguous"; operations?: string[]; matches?: string[] }
  /** A resource or operation the CLI has, with no docs page; `command` is how to run it. */
  | { ok: false; reason: "no_page"; command: string }
  /** A resource or operation that exists only in the other Product Catalog: `catalog` is the one to ask for. */
  | { ok: false; reason: "other_catalog"; command: string; catalog: Catalog };

/** Which Product Catalog's pages to show. Docs never read the profile: 2.0 unless asked for 1.0. */
export type Catalog = "v1" | "v2";

/** Strip control characters that could inject terminal escape sequences, keeping the whitespace a reader actually wants. */
export function stripControlChars(s: string): string {
  // eslint-disable-next-line no-control-regex -- deliberately matching C0 (except \t\n\r) and C1 control ranges
  return s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "");
}

/** Read a response body, aborting once it exceeds `MAX_DOC_BYTES`. Returns null if it does. */
async function readCappedText(r: Response): Promise<string | null> {
  const contentLength = r.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_DOC_BYTES) return null;

  if (!r.body) {
    const text = await r.text();
    return text.length > MAX_DOC_BYTES ? null : text;
  }

  const reader = r.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_DOC_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf-8");
}

type Fetched = { body: string } | { missing: true } | { offline: true };

/** A page's text; `missing` only for a 404, anything else that fails is `offline`. */
async function fetchPage(url: string): Promise<Fetched> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (r.status === 404) return { missing: true };
    const body = r.ok ? await readCappedText(r) : null;
    return body === null ? { offline: true } : { body };
  } catch {
    return { offline: true };
  }
}

async function fetchText(url: string): Promise<string | null> {
  const page = await fetchPage(url);
  return "body" in page ? page.body : null;
}

async function readFreshCache(path: string): Promise<string | null> {
  try {
    const info = await stat(path);
    if (Date.now() - info.mtimeMs > TTL_MS) return null;
    return await readFile(path, "utf-8");
  } catch {
    return null;
  }
}

async function writeCache(path: string, body: string): Promise<void> {
  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(cacheDir(), { recursive: true, mode: 0o700 });
    await writeFile(path, body);
  } catch {
    /* cache write failures must not break the command */
  }
}

/** SDK method names are camelCase/snake_case; doc slugs are kebab-case. */
function toKebab(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/_/g, "-")
    .toLowerCase();
}

function singular(seg: string): string {
  return seg
    .replace(/ies$/, "y")
    .replace(/ses$/, "s")
    .replace(/s$/, "");
}

/** Filler words dropped when token-matching an SDK name against a doc slug. */
const FILLER = new Set(["a", "an", "the", "for", "to", "of", "and", "with", "as"]);

/** Significant kebab tokens of a string (filler words removed). */
function sigTokens(s: string): string[] {
  return toKebab(s)
    .split("-")
    .filter((t) => t && !FILLER.has(t));
}

let memoIndex: SitemapIndex | null = null;

/** TEST-ONLY: drop the in-memory sitemap (and resolved host) so tests can re-fetch. */
export function __resetDocsMemoForTest(): void {
  memoIndex = null;
  cachedHost = null;
}

/** @internal exported for tests */
export function parseSitemap(xml: string): SitemapIndex {
  const resources = new Map<string, Map<string, string>>();
  for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
    const path = m[1].replace(resolveHost(), "");
    if (!path.startsWith(`${API_PREFIX}/`)) continue;
    const rest = path.slice(API_PREFIX.length + 1); // e.g. "customers/create-a-customer"
    const slash = rest.indexOf("/");
    if (slash === -1) continue; // resource landing page, not an operation
    const seg = rest.slice(0, slash);
    // Skip versioned/legacy trees (/docs/api/v1/..., /docs/api/v2/pcv-1/...).
    // The CLI targets the current (unversioned) API; treating "v1" as a
    // resource would surface a bogus resource grouping every v1 page.
    if (/^v\d+$/.test(seg)) continue;
    const op = rest.slice(slash + 1);
    if (!resources.has(seg)) resources.set(seg, new Map());
    resources.get(seg)!.set(op, path);
  }
  return { resources };
}

/** Load the sitemap (fresh cache → network → stale cache). Returns null if unavailable. */
async function loadIndex(): Promise<SitemapIndex | null> {
  if (memoIndex) return memoIndex;

  const cached = await readFreshCache(sitemapCache());
  if (cached) {
    memoIndex = deserialize(cached);
    return memoIndex;
  }

  const xml = await fetchText(`${resolveHost()}/sitemap.xml`);
  if (xml) {
    memoIndex = parseSitemap(xml);
    await writeCache(sitemapCache(), serialize(memoIndex));
    return memoIndex;
  }

  // Network failed — fall back to a stale cache if one exists.
  try {
    const stale = await readFile(sitemapCache(), "utf-8");
    memoIndex = deserialize(stale);
    return memoIndex;
  } catch {
    return null;
  }
}

function serialize(idx: SitemapIndex): string {
  const obj: Record<string, Record<string, string>> = {};
  for (const [seg, ops] of idx.resources) obj[seg] = Object.fromEntries(ops);
  return JSON.stringify(obj);
}

function deserialize(json: string): SitemapIndex {
  const obj = JSON.parse(json) as Record<string, Record<string, string>>;
  const resources = new Map<string, Map<string, string>>();
  for (const [seg, ops] of Object.entries(obj)) {
    resources.set(seg, new Map(Object.entries(ops)));
  }
  return { resources };
}

/** Map a CLI resource name (often singular, e.g. "customer") to a sitemap segment. @internal */
export function resolveSegment(idx: SitemapIndex, name: string): string | null {
  const r = idx.resources;
  const normalized = name.replace(/-/g, "_");
  if (r.has(name)) return name;
  if (r.has(normalized)) return normalized;
  for (const cand of [`${normalized}s`, normalized.replace(/y$/, "ies"), `${normalized}es`]) {
    if (r.has(cand)) return cand;
  }
  const want = singular(normalized);
  for (const seg of r.keys()) {
    if (singular(seg) === want) return seg;
  }
  return null;
}

/** Find a docs page by the OpenAPI operation ID, without guessing its resource. */
function pathsForOperationId(idx: SitemapIndex, id: string): string[] {
  const slug = id.replace(/_/g, "-");
  const paths: string[] = [];
  for (const ops of idx.resources.values()) {
    const path = ops.get(slug);
    if (path) paths.push(path);
  }
  return paths;
}

/**
 * Resolve an operation to its sitemap op-path. Tries, in order:
 *   1. exact slug,
 *   2. kebab of the SDK name (exact),
 *   3. kebab-prefix match (so `create` → the shortest `create-*`),
 *   4. unique token-subset — the one slug whose significant tokens are a
 *      superset of the SDK name's (filler words ignored), e.g.
 *      `checkoutOneTimeForItems` → `checkout-charge-items-and-one-time-charges`.
 *      Only used when exactly one slug matches, to avoid silent mis-resolution.
 * Returns null when nothing matches (caller shows the op list).
 * @internal exported for tests
 */
export function resolveOp(ops: Map<string, string>, op: string): string | null {
  if (ops.has(op)) return op;
  const k = toKebab(op);
  if (ops.has(k)) return k;
  const prefix = [...ops.keys()].filter((s) => s === k || s.startsWith(`${k}-`));
  if (prefix.length) return prefix.sort((a, b) => a.length - b.length)[0];

  const want = sigTokens(op);
  if (want.length) {
    const subset = [...ops.keys()].filter((s) => {
      const have = new Set(sigTokens(s));
      return want.every((t) => have.has(t));
    });
    if (subset.length === 1) return subset[0];
  }
  return null;
}

/** A docs page's markdown: fresh cache, network, then stale cache. */
async function fetchMarkdownPage(path: string): Promise<Fetched> {
  const url = `${resolveHost()}${path}.md`;
  const cachePath = join(cacheDir(), `${path.replace(/[^a-z0-9]/gi, "_")}.md`);
  const fresh = await readFreshCache(cachePath);
  if (fresh !== null) return { body: fresh };
  const page = await fetchPage(url);
  if ("body" in page) {
    await writeCache(cachePath, page.body);
    return page;
  }
  // Network miss or a page gone from the docs: serve a stale cache if present, as before.
  try {
    return { body: await readFile(cachePath, "utf-8") };
  } catch {
    return page;
  }
}

async function fetchMarkdown(path: string): Promise<string | null> {
  const page = await fetchMarkdownPage(path);
  return "body" in page ? page.body : null;
}

/** A resource's docs folder when the sitemap has no pages under it: `plan` → `plans`. */
function pluralSegment(resource: string): string {
  const snake = resource.replace(/-/g, "_");
  if (/[^aeiou]y$/.test(snake)) return `${snake.slice(0, -1)}ies`;
  if (/(s|x|ch|sh)$/.test(snake)) return `${snake}es`;
  return `${snake}s`;
}

/** Product Catalog 1.0 pages live apart from the sitemap's 2.0 pages. */
const PC1_PREFIX = `${API_PREFIX}/v2/pcv-1`;

function ok(path: string, body: string, matched?: string): DocResult {
  return { ok: true, url: `${resolveHost()}${path}.md`, body, ...(matched ? { matched } : {}) };
}

/** Sorted list of resource segments known to the sitemap. Empty if offline+cold. */
export async function listResources(): Promise<string[]> {
  const idx = await loadIndex();
  if (!idx) return [];
  return [...idx.resources.keys()].sort();
}

/*
 * The lookups below take the command tree (`root`), so a docs name resolves
 * exactly as the command of that name would.
 */

/**
 * The CLI resource a docs name refers to: a CLI name or spelling (`itemPrice`),
 * or a docs folder (`plans`, `item_prices`, `entitlements`), as a pasted path has.
 */
function apiResource(root: Command, name: string): string | undefined {
  for (const candidate of [name, name.replace(/ies$/, "y"), name.replace(/es$/, ""), name.replace(/s$/, "")]) {
    const resource = resolveApiResource(root, candidate);
    if (resource) return resource;
  }
  return undefined;
}

/** The sitemap segment for a docs name, trying the CLI resource it names first (`itemPrice` → `item_prices`). */
function segmentFor(idx: SitemapIndex, root: Command, name: string): string | null {
  const resource = apiResource(root, name);
  return (resource && resolveSegment(idx, resource)) || resolveSegment(idx, name);
}

/** The catalogs a CLI resource has operations in. */
function catalogsOf(resource: string): Set<Catalog> {
  const catalogs = new Set<Catalog>();
  for (const { ids } of apiOperations(resource)) {
    if (ids.v1) catalogs.add("v1");
    if (ids.v2) catalogs.add("v2");
  }
  return catalogs;
}

/**
 * Page names for a resource (sorted). For 2.0, the sitemap's pages, else the
 * CLI's operation names; for 1.0, which the sitemap barely lists, the CLI's
 * 1.0 operation names.
 */
export async function listOperations(root: Command, name: string, catalog: Catalog = "v2"): Promise<string[]> {
  const idx = await loadIndex();
  if (!idx) return [];
  const seg = catalog === "v2" ? segmentFor(idx, root, name) : null;
  if (seg) return [...idx.resources.get(seg)!.keys()].sort();
  const resource = apiResource(root, name);
  if (!resource) return [];
  return apiOperations(resource).filter(({ ids }) => ids[catalog]).map(({ command }) => command);
}

/** Fetch the resource overview page markdown. */
export async function fetchResource(root: Command, name: string, catalog: Catalog = "v2"): Promise<DocResult> {
  const idx = await loadIndex();
  if (!idx) return { ok: false, reason: "offline" };
  const seg = segmentFor(idx, root, name);
  const resource = apiResource(root, name);
  if (!seg && !resource) return { ok: false, reason: "not_found" };
  if (resource) {
    const catalogs = catalogsOf(resource);
    if (!catalogs.has(catalog) && catalogs.size === 1) {
      return { ok: false, reason: "other_catalog", command: resource, catalog: [...catalogs][0]! };
    }
  }
  const folder = seg ?? pluralSegment(resource!);
  const path = catalog === "v1" ? `${PC1_PREFIX}/${folder}` : `${API_PREFIX}/${folder}`;
  const page = await fetchMarkdownPage(path);
  if ("body" in page) return ok(path, page.body);
  if ("offline" in page) return { ok: false, reason: "offline" };
  return resource ? { ok: false, reason: "no_page", command: resource } : { ok: false, reason: "not_found" };
}

/**
 * Fetch an operation's page in one catalog, 2.0 unless asked for 1.0. An
 * operation the CLI knows (by name, alias or spelling) resolves exactly and
 * never falls back to a neighbour's page; one that exists only in the other
 * catalog says so. Only a name the CLI doesn't know is matched to the closest
 * 2.0 page, and the result says which one.
 */
export async function fetchOperation(root: Command, name: string, op: string, catalog: Catalog = "v2"): Promise<DocResult> {
  const idx = await loadIndex();
  if (!idx) return { ok: false, reason: "offline" };
  const seg = segmentFor(idx, root, name);
  const resource = apiResource(root, name);
  const known = resource ? resolveApiOperation(root, resource, op) : undefined;
  if (known && (known.ids.v1 || known.ids.v2)) return fetchKnownOperation(idx, seg, known, catalog);

  const ops = catalog === "v2" && seg ? idx.resources.get(seg)! : undefined;
  if (!ops) {
    return { ok: false, reason: "not_found", operations: resource ? await listOperations(root, name, catalog) : undefined };
  }
  const exact = ops.get(op);
  const slug = exact ? op : resolveOp(ops, op);
  if (!slug) return { ok: false, reason: "not_found", operations: [...ops.keys()].sort() };
  const path = ops.get(slug)!;
  const body = await fetchMarkdown(path);
  if (body === null) return { ok: false, reason: "offline" };
  return ok(path, body, exact ? undefined : slug);
}

async function fetchKnownOperation(
  idx: SitemapIndex,
  seg: string | null,
  known: OperationIdentity,
  catalog: Catalog,
): Promise<DocResult> {
  const command = `${known.resource} ${known.command}`;
  const id = known.ids[catalog];
  if (!id) return { ok: false, reason: "other_catalog", command, catalog: catalog === "v1" ? "v2" : "v1" };
  if (catalog === "v2") {
    const matches = pathsForOperationId(idx, id);
    if (matches.length > 1) return { ok: false, reason: "ambiguous", matches };
    if (matches.length === 1) return pageOrReason(matches[0]!, command);
  }
  // Not in the sitemap: 1.0 pages never are, and it leaves out some 2.0 pages
  // (`usage pdf`, the `price-ramp` operations). Try the page's own URL.
  const prefix = catalog === "v1" ? PC1_PREFIX : API_PREFIX;
  return pageOrReason(`${prefix}/${seg ?? pluralSegment(known.resource)}/${id.replace(/_/g, "-")}`, command);
}

/** A known operation's page; a 404 (and no cached copy) means the docs have no page for it, not that we're offline. */
async function pageOrReason(path: string, command: string): Promise<DocResult> {
  const page = await fetchMarkdownPage(path);
  if ("body" in page) return ok(path, page.body);
  return "offline" in page ? { ok: false, reason: "offline" } : { ok: false, reason: "no_page", command };
}

/**
 * A docs page typed as one word: a path (`subscriptions/subscription-object`,
 * `events/webhook/payment_refunded`), a docs path (`/docs/api/v2/pcv-1/plans/create-a-plan.md`)
 * or a full URL. The first segment is the resource and the rest the operation;
 * a `v2/pcv-1/` path asks for the Product Catalog 1.0 page.
 */
export function parseDocsPath(input: string): { resource: string; operation?: string; catalog?: Catalog } {
  let path = input
    .trim()
    .replace(/^https?:\/\/[^/]+/i, "")
    .replace(/[?#].*$/, "")
    .replace(/\.md$/i, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/^docs\/api\//, "");
  let catalog: Catalog | undefined;
  if (path.startsWith("v2/pcv-1/")) {
    catalog = "v1";
    path = path.slice("v2/pcv-1/".length);
  }
  const slash = path.indexOf("/");
  if (slash === -1) return { resource: path, catalog };
  return { resource: path.slice(0, slash), operation: path.slice(slash + 1), catalog };
}
