#!/usr/bin/env bun
/**
 * Code generator: reads the Chargebee Node.js SDK's endpoint registry and the
 * public OpenAPI specs, then generates TypeScript command files using Commander.
 *
 * Source:
 *   - chargebee SDK's api_endpoints.ts (resources + operations)
 *   - public OpenAPI specs (operationIds for code-sample generation):
 *       v2 PC2: chargebee_api_v2_pc_v2_spec.json
 *       v2 PC1: chargebee_api_v2_pc_v1_spec.json
 * Output: src/commands/generated/ (one file per resource + registry.ts)
 *
 * Usage:
 *   bun run src/tools/generate.ts [options]
 *
 * Options:
 *   --out <dir>            Output directory (default: src/commands/generated)
 *   --spec-url-v2 <url>    Override the PC2 OpenAPI spec URL
 *   --spec-url-v1 <url>    Override the PC1 OpenAPI spec URL
 *   --spec-file-v2 <path>  Use a local PC2 spec file instead of fetching
 *   --spec-file-v1 <path>  Use a local PC1 spec file instead of fetching
 *   --source-sha <sha>      Pin default spec URLs and generated marker to this
 *                           chargebee/openapi commit (default: newest spec commit)
 *   --offline              Use cached specs only; fail if cache is missing
 *   --refresh              Force re-fetch even if a cached copy exists
 *   --strict               Accepted for backwards compatibility; no longer gates on
 *                          missing operationIds (an empty id is a spec fact, not a
 *                          generator failure). Real problems (spec fetch failure,
 *                          catalog-assertion mismatches) always fail regardless.
 */
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

import { getOperation } from "@chargebee/code-sample-generator/node";

import {
  auditDescriptorCompatibility,
  auditOperationIds,
} from "./audit-operation-ids.js";
import { sectionTitle } from "../lib/help-style.js";
import { specArgument, specExample, operationHelp, type ArgumentHelp } from "./command-help.js";
import { isReadOnlyOperation } from "../lib/api/write-gate.js";

const { Endpoints } = await import(
  join(process.cwd(), "node_modules/chargebee/esm/resources/api_endpoints.js")
);

const args = process.argv.slice(2);
function flag(name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
function has(name: string): boolean {
  return args.includes(name);
}

const outDir = resolve(flag("--out") ?? "src/commands/generated");
const cacheDir = resolve(".cache/specs");
const sourceMarker = join(outDir, ".openapi-source-sha");
const cacheSourceMarker = join(cacheDir, ".openapi-source-sha");

function readSourceMarker(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const value = readFileSync(path, "utf-8").trim();
  return /^[0-9a-f]{40}$/.test(value) ? value : undefined;
}

const cachedSourceSha = readSourceMarker(cacheSourceMarker);

async function resolveSourceSha(): Promise<string> {
  const requested = flag("--source-sha");
  if (requested) return requested;

  if (has("--offline")) {
    if (cachedSourceSha) return cachedSourceSha;
    throw new Error(
      "--offline requires --source-sha or a cached spec revision. Run once online to populate .cache/specs/.",
    );
  }

  const response = await fetch(
    "https://api.github.com/repos/chargebee/openapi/commits?path=spec&per_page=1",
    { headers: { Accept: "application/vnd.github+json" } },
  );
  if (!response.ok) {
    throw new Error(`Unable to resolve the latest public spec commit: HTTP ${response.status}`);
  }
  const commits = (await response.json()) as Array<{ sha?: string }>;
  if (!commits[0]?.sha) throw new Error("chargebee/openapi returned no commits touching spec/");
  return commits[0].sha;
}

const SOURCE_SHA = await resolveSourceSha();
if (!/^[0-9a-f]{40}$/.test(SOURCE_SHA)) {
  throw new Error(`Invalid chargebee/openapi source SHA: ${SOURCE_SHA}`);
}

const DEFAULT_SPEC_BASE = `https://raw.githubusercontent.com/chargebee/openapi/${SOURCE_SHA}/spec`;

const specUrlV2Override = flag("--spec-url-v2");
const specUrlV1Override = flag("--spec-url-v1");
const SPEC_V2_URL =
  specUrlV2Override ??
  `${DEFAULT_SPEC_BASE}/chargebee_api_v2_pc_v2_spec.json`;
const SPEC_V1_URL =
  specUrlV1Override ??
  `${DEFAULT_SPEC_BASE}/chargebee_api_v2_pc_v1_spec.json`;

const SPEC_FETCH_TIMEOUT_MS = 120_000;

type CatalogTag = "pc1" | "pc2" | "both";

interface Operation {
  sdkAction: string;
  cliCommand: string;
  legacyCliCommand?: string;
  /** The spec's operation IDs in kebab-case (the docs page names), accepted as hidden aliases. */
  operationAliases: string[];
  method: string;
  jsonInput: boolean;
  hasId: boolean;
  urlPrefix: string;
  urlSuffix: string;
  operationIdV2: string;
  operationIdV1: string;
  /** Catalog this operation is exclusive to, or "both"/unknown (never filtered). */
  catalog: CatalogTag;
  /** Human-readable summary resolved from the spec (v2 precedence), or a fallback. */
  summary: string;
  argument?: ArgumentHelp;
  example?: string[];
}

interface Resource {
  sdkName: string;
  cliName: string;
  snakeName: string;
  humanName: string;
  operations: Operation[];
}

/**
 * Escape hatch: operation keys (`sdkName.sdkAction`) to force-classify as "both"
 * (never gated), in case a genuine public-spec gap ever mis-tags a cross-catalog
 * operation as exclusive. Normally empty — catalog membership is derived per
 * operation directly from the specs.
 */
const FORCE_BOTH = new Set<string>([]);

/**
 * Resources intentionally omitted from code-sample-generator because their
 * operations are not supported consistently across Chargebee SDK languages.
 * The CLI command remains usable through the Node SDK, but must not advertise
 * a code-sample operation that the installed generator cannot resolve.
 */
const CODE_SAMPLE_UNSUPPORTED_SDK_RESOURCES = new Set(["nonSubscription"]);

/**
 * Sanity assertions: core operations whose catalog must classify as expected.
 * A mismatch fails generation loudly so a spec change can't silently mis-gate the
 * catalog-defining operations. Keyed by `sdkName.sdkAction`.
 */
const CATALOG_OP_ASSERTIONS: Record<string, "pc1" | "pc2"> = {
  "plan.list": "pc1",
  "addon.list": "pc1",
  "item.list": "pc2",
  "itemPrice.list": "pc2",
  "itemFamily.list": "pc2",
};

/** Derive an operation's catalog from which specs contain it. Fail open to "both". */
function deriveOpCatalog(opIdV2: string, opIdV1: string, key: string): CatalogTag {
  if (FORCE_BOTH.has(key)) return "both";
  const hasV2 = !!opIdV2;
  const hasV1 = !!opIdV1;
  if (hasV2 && !hasV1) return "pc2";
  if (hasV1 && !hasV2) return "pc1";
  return "both"; // present in both, or neither (unmapped) ⇒ fail open
}

function camelToKebab(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase();
}
/**
 * Keep an operation ID alias only when it names exactly one operation and no
 * command already uses it: an alias must never change which operation runs.
 */
function resolveOperationAliases(sdkName: string, ops: Operation[], commandNames: ReadonlySet<string>): void {
  const owners = new Map<string, Operation[]>();
  for (const op of ops) {
    op.operationAliases = [...new Set(op.operationAliases)].filter((alias) => alias !== op.cliCommand && alias !== op.legacyCliCommand);
    for (const alias of op.operationAliases) owners.set(alias, [...(owners.get(alias) ?? []), op]);
  }
  for (const [alias, claimedBy] of owners) {
    if (claimedBy.length === 1 && !commandNames.has(alias)) continue;
    const why = claimedBy.length > 1 ? `claimed by ${claimedBy.map((op) => op.cliCommand).join(", ")}` : "already a command name";
    console.log(`Skipped alias ${camelToKebab(sdkName)} ${alias}: ${why}`);
    for (const op of claimedBy) op.operationAliases = op.operationAliases.filter((a) => a !== alias);
  }
}
function previousCommandName(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase();
}
function camelToSnake(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}
function toPascal(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const IRREGULAR_PLURALS: Record<string, string> = {
  entity: "entities", family: "families", history: "histories",
  entry: "entries", policy: "policies", currency: "currencies",
};
function pluralize(word: string): string {
  if (IRREGULAR_PLURALS[word]) return IRREGULAR_PLURALS[word];
  if (/(?:s|x|sh|ch)$/.test(word)) return word + "es";
  return word + "s";
}
function humanName(kebab: string): string {
  const parts = kebab.split("-");
  parts[parts.length - 1] = pluralize(parts[parts.length - 1]);
  return parts.join(" ");
}

/** Normalise a path so SDK `{id}` and spec `{customer-id}` placeholders match. */
function normPath(p: string): string {
  return p.replace(/\{[^}]+\}/g, "{}").replace(/\/+$/, "");
}

async function fetchText(url: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SPEC_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

interface LoadedSpec {
  spec: Record<string, unknown>;
  fetchedToCache: boolean;
}

/** Load a spec from a file override, its revision-scoped cache, or the network. */
async function loadSpec(
  label: string,
  url: string,
  fileOverride: string | undefined,
  cacheName: string,
  useCanonicalCache: boolean,
): Promise<LoadedSpec> {
  if (fileOverride) {
    console.log(`[${label}] using local file ${fileOverride}`);
    return {
      spec: JSON.parse(readFileSync(resolve(fileOverride), "utf-8")),
      fetchedToCache: false,
    };
  }

  // The revision directory is cache provenance: files from different immutable
  // public commits can never be mistaken for each other after an interrupted run.
  const cachePath = join(cacheDir, SOURCE_SHA, cacheName);
  const cached = useCanonicalCache && existsSync(cachePath);

  if (cached && !has("--refresh")) {
    console.log(`[${label}] using cached spec ${cachePath}`);
    return {
      spec: JSON.parse(readFileSync(cachePath, "utf-8")),
      fetchedToCache: false,
    };
  }

  if (has("--offline")) {
    const provenance = cachedSourceSha ?? "unknown";
    throw new Error(
      `[${label}] --offline cannot use ${cachePath} for chargebee/openapi@${SOURCE_SHA} ` +
        `(cached revision: ${provenance}). Run once online to populate that revision.`,
    );
  }

  console.log(`[${label}] fetching ${url}`);
  const text = await fetchText(url);
  const spec = JSON.parse(text) as Record<string, unknown>;
  if (useCanonicalCache) {
    mkdirSync(join(cacheDir, SOURCE_SHA), { recursive: true });
    writeFileSync(cachePath, text);
  }
  return {
    spec,
    fetchedToCache: useCanonicalCache,
  };
}

interface SpecOp {
  operationId: string;
  summary: string;
  argument?: ArgumentHelp;
  example?: (resource: string, operation: string) => string[] | undefined;
}

/** Build a (METHOD:normalised-path) → {operationId, summary} map from a spec. */
function buildSpecMap(spec: Record<string, unknown>): Map<string, SpecOp> {
  const map = new Map<string, SpecOp>();
  const paths = (spec.paths ?? {}) as Record<string, Record<string, unknown>>;
  for (const [path, pathItem] of Object.entries(paths)) {
    for (const method of ["get", "post", "put", "delete", "patch"]) {
      const op = pathItem[method] as Record<string, unknown> | undefined;
      if (op?.operationId) {
        map.set(`${method.toUpperCase()}:${normPath(path)}`, {
          operationId: op.operationId as string,
          summary: typeof op.summary === "string" ? op.summary.trim() : "",
          argument: specArgument(spec, path, pathItem, op),
          example: (resource, operation) => specExample(spec, resource, operation, path, pathItem, op),
        });
      }
    }
  }
  return map;
}

/** Turn an operationId like "retrieve_a_business_entity" into "Retrieve a business entity". */
function humanizeOperationId(operationId: string | undefined): string {
  const words = (operationId ?? "").replace(/_/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** Turn an SDK action like "addContact" / "createForChargeItem" into "Add contact". */
function humanizeAction(action: string): string {
  const words = action
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase()
    .trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

async function loadEndpoints(): Promise<Resource[]> {
  const specFileV2 = flag("--spec-file-v2");
  const specFileV1 = flag("--spec-file-v1");
  const canonicalV2 = !specFileV2 && !specUrlV2Override;
  const canonicalV1 = !specFileV1 && !specUrlV1Override;

  const [loadedV2, loadedV1] = await Promise.all([
    loadSpec(
      "v2-pc2",
      SPEC_V2_URL,
      specFileV2,
      "chargebee_api_v2_pc_v2_spec.json",
      canonicalV2,
    ),
    loadSpec(
      "v2-pc1",
      SPEC_V1_URL,
      specFileV1,
      "chargebee_api_v2_pc_v1_spec.json",
      canonicalV1,
    ),
  ]);
  if (
    canonicalV2 &&
    canonicalV1 &&
    (loadedV2.fetchedToCache || loadedV1.fetchedToCache || cachedSourceSha !== SOURCE_SHA)
  ) {
    // Point offline-without-a-SHA at this revision only after both canonical
    // specs loaded successfully. File and URL overrides never update it.
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cacheSourceMarker, `${SOURCE_SHA}\n`);
  }

  const specV2 = loadedV2.spec;
  const specV1 = loadedV1.spec;
  const v2Map = buildSpecMap(specV2);
  const v1Map = buildSpecMap(specV1);
  console.log(`Loaded operationIds: PC2=${v2Map.size}, PC1=${v1Map.size}`);

  const resources: Resource[] = [];

  for (const [sdkName, endpoints] of Object.entries(Endpoints)) {
    const ops: Operation[] = (endpoints as unknown[]).map((ep: unknown) => {
      const t = ep as [string, string, string, string | null, boolean, string | null, boolean];
      const cliCommand = camelToKebab(t[0]);
      const previousName = previousCommandName(t[0]);
      const urlPrefix = t[2];
      const urlSuffix = t[3] ?? "";
      const hasId = t[4] === true;
      const fullPath = hasId ? `${urlPrefix}/{id}${urlSuffix}` : `${urlPrefix}${urlSuffix}`;
      const key = `${t[1]}:${normPath(fullPath)}`;
      const specV2Op = v2Map.get(key);
      const specV1Op = v1Map.get(key);
      const supportsCodeSamples = !CODE_SAMPLE_UNSUPPORTED_SDK_RESOURCES.has(sdkName);
      const operationIdV2 = supportsCodeSamples ? (specV2Op?.operationId ?? "") : "";
      const operationIdV1 = supportsCodeSamples ? (specV1Op?.operationId ?? "") : "";
      // Every mapped operation ID, code samples or not: they name the docs pages agents read.
      // Trim stray separators as docs page names do: `retrieve_an_attached_item_` → `retrieve-an-attached-item`.
      const operationAliases = [specV2Op?.operationId, specV1Op?.operationId]
        .filter((id): id is string => !!id)
        .map((id) => camelToKebab(id).replace(/^-+|-+$/g, ""))
        .filter((alias) => alias !== "");

      return {
        sdkAction: t[0],
        cliCommand,
        legacyCliCommand: previousName === cliCommand ? undefined : previousName,
        operationAliases,
        method: t[1],
        jsonInput: t[6] === true,
        urlPrefix,
        urlSuffix,
        hasId,
        operationIdV2,
        operationIdV1,
        catalog: deriveOpCatalog(operationIdV2, operationIdV1, `${sdkName}.${t[0]}`),
        // A spec operation can lose its summary; its operationId is the docs title in snake_case.
        summary:
          specV2Op?.summary ||
          specV1Op?.summary ||
          humanizeOperationId(specV2Op?.operationId ?? specV1Op?.operationId) ||
          humanizeAction(t[0]),
        argument: specV2Op?.argument ?? specV1Op?.argument,
        // A mapped PC2 operation is authoritative, even when its schema cannot
        // produce a safe example. Never fill that gap from the PC1 spec.
        example: specV2Op
          ? specV2Op.example?.(camelToKebab(sdkName), camelToKebab(t[0]))
          : specV1Op?.example?.(camelToKebab(sdkName), camelToKebab(t[0])),
      };
    });

    ops.sort((a, b) => a.sdkAction.localeCompare(b.sdkAction));

    const commandNames = new Set<string>();
    for (const op of ops) {
      for (const name of [op.cliCommand, op.legacyCliCommand]) {
        if (!name) continue;
        if (commandNames.has(name)) throw new Error(`Duplicate CLI command ${sdkName} ${name}`);
        commandNames.add(name);
      }
    }
    resolveOperationAliases(sdkName, ops, commandNames);


    // Schema-only SDK keys (token, contact, discount, …) have no operations.
    // They are valid Chargebee objects / docs pages, not callable CLI commands.
    if (ops.length === 0) continue;
    const cliName = camelToKebab(sdkName);
    resources.push({
      sdkName,
      cliName,
      snakeName: camelToSnake(sdkName),
      humanName: humanName(cliName),
      operations: ops,
    });
  }

  // Sanity-check the catalog-defining operations classified as expected.
  const assertionMismatches: string[] = [];
  for (const r of resources) {
    for (const op of r.operations) {
      const key = `${r.sdkName}.${op.sdkAction}`;
      const expected = CATALOG_OP_ASSERTIONS[key];
      if (expected && op.catalog !== expected) {
        assertionMismatches.push(`${key}: expected ${expected}, got ${op.catalog}`);
      }
    }
  }
  if (assertionMismatches.length > 0) {
    throw new Error(
      `Catalog operation assertion(s) failed — the public spec may have changed:\n  ` +
        assertionMismatches.join("\n  ")
    );
  }

  resources.sort((a, b) => a.sdkName.localeCompare(b.sdkName));
  return resources;
}

function esc(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Only the standard List API (`list`) honors filter operator suffixes.
 * `list-*` variants are sub-resource / specialized listings that do not, so
 * they must not get the filter help block or the bare-key warning.
 */
function isListOp(cliCommand: string): boolean {
  return cliCommand === "list";
}

/** Resources whose operations start or report an asynchronous export job. */
function isExportJobResource(sdkName: string): boolean {
  return sdkName === "export";
}

/** After-help block for `--wait` / `--download-to` on an export operation. */
function exportJobHelp(cliCommand: string): string {
  const lines = cliCommand === "retrieve"
    ? [
        "  Wait for a running export:  chargebee export retrieve <export-id> --wait",
        "  Download its file:          chargebee export retrieve <export-id> --download-to <file-or-dir>",
      ]
    : [
        `  Start, wait and download:   chargebee export ${cliCommand} --download-to ${cliCommand}.zip`,
        `  Download into a directory:  chargebee export ${cliCommand} --download-to ./exports`,
        `  Start and wait only:        chargebee export ${cliCommand} --wait`,
        "  Resume after 15 minutes:    chargebee export retrieve <export-id> --download-to <file-or-dir>",
      ];
  const notes = [
    "  Waiting stops after 15 minutes; the export keeps running and can be resumed.",
    "  A path without an extension gets the export's own (.zip). A directory must already exist;",
    "  the file is then named <operation>-<export-id>.zip.",
  ];
  return `\n${sectionTitle("WAIT AND DOWNLOAD")}\n${lines.join("\n")}\n\n${notes.join("\n")}\n`;
}

function generateResourceFile(r: Resource): string {
  const L: string[] = [];

  L.push(`// Code generated by src/tools/generate.ts from Chargebee SDK endpoints. DO NOT EDIT.`);
  L.push(`// Regenerate with: bun run generate\n`);
  const hasGatedOp = r.operations.some((op) => op.catalog !== "both");
  const hasListOp = r.operations.some((op) => isListOp(op.cliCommand));
  const hasIdOp = r.operations.some((op) => op.hasId);
  const sdkImports = hasGatedOp
    ? "getClient, ensureWriteAllowed, ensureCatalogAllowed"
    : "getClient, ensureWriteAllowed";
  const stdinFns = ["loadOperationParams"];
  if (hasIdOp) stdinFns.push("takeResourceId");
  if (r.operations.some((op) => !op.hasId)) stdinFns.push("readJsonMarker");
  if (hasListOp) stdinFns.push("warnBareJsonFilters");
  // Export jobs can wait for completion and download the file (export-job.ts).
  const exportJob = isExportJobResource(r.sdkName);

  L.push(`import { Option, type Command } from "commander";\n`);
  L.push(`import { ${sdkImports} } from "../../lib/api/sdk.js";`);
  L.push(`import { ${exportJob ? "handleSdkError" : "handleSdkError, printResult"} } from "../../lib/api/print.js";`);
  if (exportJob) {
    L.push(`import { finishExport, prepareExportJob } from "../../lib/api/export-job.js";`);
  }
  L.push(`import { ${hasIdOp ? "assertResourceId, " : ""}handleCodeSample } from "../../lib/api/generated-command.js";`);
  if (hasListOp) {
    L.push(`import { warnBareListFilters } from "../../lib/codesample/index.js";`);
  }
  L.push(`import { ${stdinFns.join(", ")} } from "../../lib/api/stdin-params.js";\n`);
  if (r.operations.some((op) => op.method.toUpperCase() === "GET")) {
    L.push(`import { toSdkParams } from "../../lib/api/params.js";\n`);
  }

  L.push(`export function register${toPascal(r.sdkName)}(parent: Command): void {`);
  L.push(`  const cmd = parent`);
  L.push(`    .command("${r.cliName}")`);
  if (r.cliName !== r.snakeName) {
    L.push(`    .alias("${r.snakeName}")`);
  }
  L.push(`    .description("API operations for ${esc(r.humanName)}");\n`);

  for (const op of r.operations) {
    // The argument is optional at the parser level so samples work without an
    // id; for real API calls the action enforces it at runtime.
    const argument = op.argument ?? { name: "id", description: "Resource identifier." };
    const uri = op.hasId
      ? `${op.urlPrefix}/{id}${op.urlSuffix}`
      : `${op.urlPrefix}${op.urlSuffix}`;
    const csPathArgs = op.hasId
      ? `, resourceId: resource.id, pathParamName: ${op.argument ? JSON.stringify(op.argument.name) : "undefined"}`
      : "";
    const csArgs = `{ lang: opts.codeSample, opIdV2: "${esc(op.operationIdV2)}", opIdV1: "${esc(op.operationIdV1)}", method: "${op.method}", uri: "${esc(uri)}", dataFlags: opts.data ?? [], params${csPathArgs}, pcVersionFlag: opts.pcVersion }`;
    const paramOpts = `{ method: "${op.method}", jsonInput: ${op.jsonInput}, opIdV2: "${esc(op.operationIdV2)}", opIdV1: "${esc(op.operationIdV1)}", pcVersionFlag: opts.pcVersion }`;
    const sdkParams = op.method.toUpperCase() === "GET"
      ? `toSdkParams(params, "GET", ${op.sdkAction === "list"})`
      : "params";
    const isWrite =
      op.method.toUpperCase() !== "GET" && !isReadOnlyOperation(`${r.sdkName}.${op.sdkAction}`);
    const list = isListOp(op.cliCommand);
    const jobOpts = exportJob ? "; wait?: boolean; downloadTo?: string; force?: boolean" : "";
    const optsType = isWrite
      ? `{ data?: string[]; codeSample?: string; pcVersion?: string; allowWrite?: boolean; yes?: boolean${jobOpts} }`
      : `{ data?: string[]; codeSample?: string; pcVersion?: string${jobOpts} }`;
    const prepareJob = `      const job = prepareExportJob(opts, command, "${op.cliCommand}");`;
    const printCall = exportJob ? `        await finishExport(result, job);` : `        printResult(result);`;
    const writeCheck = `      await ensureWriteAllowed("${op.method}", "${r.cliName} ${op.cliCommand}", opts);`;
    const dataHelp = list
      ? "Parameters as key=value. List filters require an operator suffix (id[is]=…). Bare keys: limit, offset, include_deleted."
      : "Request parameters in key=value format; repeat for multiple fields";
    const listHelp =
      `\\n${JSON.stringify(sectionTitle("LIST FILTERS")).slice(1, -1)}\\n` +
      `  Filter fields need an operator suffix: [is], [in], [starts_with], [between], [gt], [lt], ...\\n` +
      `  Pagination uses bare keys: -d limit=10\\n` +
      `  See https://apidocs.chargebee.com/docs/api/list-ops\\n` +
      `  Per-resource Filter Params: chargebee docs ${r.cliName} list`;

    L.push(`  cmd`);
    L.push(`    .command("${op.cliCommand}")`);
    if (op.legacyCliCommand) L.push(`    .alias("${op.legacyCliCommand}")`);
    for (const alias of op.operationAliases) L.push(`    .alias("${alias}")`);
    if (op.hasId) L.push(`    .argument(${JSON.stringify(`[${argument.name}]`)}, ${JSON.stringify(argument.description)})`);
    L.push(`    .argument("[json]", "'-' reads a JSON object from stdin.")`);
    const summary = r.cliName === "subscription" && op.cliCommand === "create-with-items"
      ? "Create a subscription for an existing customer using item prices"
      : op.summary;
    L.push(`    .description(${JSON.stringify(summary)})`);
    L.push(`    .option("-d, --data <pairs...>", "${esc(dataHelp)}")`);
    // Keep in sync with CODE_SAMPLE_OPTION_HELP in lib/codesample/index.ts
    L.push(`    .option("-s, --code-sample <lang>", "Generate code sample (curl, python, nodejs, go, ruby, java, php, dotnet, list)")`);
    // Preserve the existing override for scripts without foregrounding it in help.
    L.push(`    .addOption(new Option("--pc-version <version>", "Product catalog version for the code sample (v1 or v2)").hideHelp())`);
    if (isWrite) {
      L.push(`    .option("--allow-write", "Allow this write on a live site without a confirmation prompt")`);
      // Deprecated alias kept for scripts written against v1.5.1; remove in the next major.
      L.push(`    .addOption(new Option("-y, --yes", "Deprecated alias for --allow-write").hideHelp())`);
    }
    if (exportJob) {
      L.push(`    .option("--wait", "Wait up to 15 minutes for the export to finish, then print it")`);
      L.push(`    .option("--download-to <path>", "Download the finished export to a file or an existing directory (implies --wait)")`);
      L.push(`    .option("--force", "Overwrite an existing file when downloading")`);
      L.push(`    .addHelpText("after", ${JSON.stringify(exportJobHelp(op.cliCommand))})`);
    }
    if (list) {
      L.push(`    .addHelpText("after", "${listHelp}")`);
    }
    L.push(`    .addHelpText("after", ${JSON.stringify(operationHelp(r.cliName, op.cliCommand, !!(op.operationIdV2 || op.operationIdV1), op.example, !!op.operationIdV1 && !op.operationIdV2))})`);
    // Exclusive ops: same catalog gate as a real API call. `--code-sample list`
    // is not an API, so skip. `both` ops never emit the call.
    const emitCatalogThenSample = () => {
      if (op.catalog !== "both") {
        L.push(`      if (opts.codeSample !== "list") await ensureCatalogAllowed("${op.catalog}", "${r.cliName} ${op.cliCommand}");`);
      }
      L.push(`      if (opts.codeSample) return handleCodeSample(${csArgs});`);
    };

    if (op.hasId) {
      L.push(`    .action(async (id: string | undefined, json: string | undefined, opts: ${optsType}, command: Command) => {`);
      L.push(`      const resource = takeResourceId(id, json, command);`);
      L.push(`      const params = await loadOperationParams(opts.data ?? [], resource.fromStdin, command, ${paramOpts});`);
      if (exportJob) L.push(prepareJob);
      emitCatalogThenSample();
      if (list) {
        L.push(`      if (resource.fromStdin) warnBareJsonFilters(params, "${r.cliName}");`);
        L.push(`      else warnBareListFilters(opts.data ?? [], "${r.cliName}");`);
      }
      L.push(`      if (!resource.id) command.error(${JSON.stringify(`error: missing required argument '${argument.name}'`)});`);
      L.push(`      assertResourceId(resource.id, command);`);
      if (isWrite) L.push(writeCheck);
      L.push(`      try {`);
      L.push(`        const client = await getClient();`);
      L.push(`        const result = await (client as any).${r.sdkName}.${op.sdkAction}(resource.id, ${sdkParams});`);
      L.push(printCall);
      L.push(`      } catch (e) { handleSdkError(e); }`);
      L.push(`    });\n`);
    } else {
      L.push(`    .action(async (json: string | undefined, opts: ${optsType}, command: Command) => {`);
      L.push(`      const fromStdin = readJsonMarker(json, command);`);
      L.push(`      const params = await loadOperationParams(opts.data ?? [], fromStdin, command, ${paramOpts});`);
      if (exportJob) L.push(prepareJob);
      emitCatalogThenSample();
      if (list) {
        L.push(`      if (fromStdin) warnBareJsonFilters(params, "${r.cliName}");`);
        L.push(`      else warnBareListFilters(opts.data ?? [], "${r.cliName}");`);
      }
      if (isWrite) L.push(writeCheck);
      L.push(`      try {`);
      L.push(`        const client = await getClient();`);
      L.push(`        const result = await (client as any).${r.sdkName}.${op.sdkAction}(${sdkParams});`);
      L.push(printCall);
      L.push(`      } catch (e) { handleSdkError(e); }`);
      L.push(`    });\n`);
    }
  }

  L.push(`}`);
  return L.join("\n");
}

function generateRegistry(resources: Resource[]): string {
  const L: string[] = [];

  L.push(`// Code generated by src/tools/generate.ts from Chargebee SDK endpoints. DO NOT EDIT.`);
  L.push(`// Regenerate with: bun run generate\n`);
  L.push(`import type { Command } from "commander";\n`);

  for (const r of resources) {
    L.push(`import { register${toPascal(r.sdkName)} } from "./${r.snakeName}.js";`);
  }

  L.push(`\nimport { setCommandGroup } from "../help.js";\n`);
  L.push(`// Every resource is registered as a top-level command (e.g. \`chargebee item list\`)`);
  L.push(`// and tagged into the "resource" group so help can list them together.`);
  L.push(`export function registerAll(rootCmd: Command): void {`);

  for (const r of resources) {
    L.push(`  register${toPascal(r.sdkName)}(rootCmd);`);
    L.push(`  { const cmd = rootCmd.commands.find(c => c.name() === "${r.cliName}"); if (cmd) setCommandGroup(cmd, "resource"); }`);
  }

  L.push(`}`);
  return L.join("\n");
}

function generateDocsOperations(resources: Resource[]): string {
  // Registered names only: aliases live on the commands, and lookups resolve
  // a name to its command first (src/lib/operation-names.ts).
  const entries: Record<string, Record<string, { v1: string; v2: string }>> = {};
  for (const resource of resources) {
    const operations: Record<string, { v1: string; v2: string }> = {};
    for (const op of resource.operations) {
      operations[op.cliCommand] = { v1: op.operationIdV1, v2: op.operationIdV2 };
    }
    entries[resource.cliName] = operations;
  }
  return `// Code generated by src/tools/generate.ts from Chargebee SDK endpoints and public OpenAPI specs. DO NOT EDIT.\n` +
    `// Regenerate with: bun run generate\n\n` +
    `export const docsOperationIds: Record<string, Record<string, { v1: string; v2: string }>> = ${JSON.stringify(entries, null, 2)};\n`;
}

const resources = await loadEndpoints();
const totalOps = resources.reduce((n, r) => n + r.operations.length, 0);

const { unmapped } = auditOperationIds(resources);
if (unmapped.length > 0) {
  // Informational only: these SDK endpoints have no operationId in either public
  // spec, so `--code-sample` is unavailable for them. This is not a failure — the
  // command is still generated from the SDK and works against the API.
  console.log(`\nℹ ${unmapped.length} operation(s) have no operationId in either spec (no code sample):`);
  for (const id of unmapped) console.log(`    ${id}`);
}

const { missing } = auditDescriptorCompatibility(
  resources,
  (version, operationId) => getOperation(version, operationId) !== undefined,
);
if (missing.length > 0) {
  throw new Error(
    `The installed @chargebee/code-sample-generator does not contain ${missing.length} ` +
      `operation descriptor(s) required by chargebee/openapi@${SOURCE_SHA}:\n  ` +
      missing
        .map(({ command, version, operationId }) => `${command}: ${version}/${operationId}`)
        .join("\n  ") +
      "\nPublish and install a compatible @chargebee/code-sample-generator version before releasing these commands.",
  );
}

const allOps = resources.flatMap((r) => r.operations.map((op) => ({ name: `${r.cliName} ${op.cliCommand}`, catalog: op.catalog })));
const pc1Ops = allOps.filter((o) => o.catalog === "pc1");
const pc2Ops = allOps.filter((o) => o.catalog === "pc2");
console.log(
  `\nCatalog filtering (gated operations): ${pc1Ops.length} PC1-only, ${pc2Ops.length} PC2-only, ` +
    `${allOps.length - pc1Ops.length - pc2Ops.length} catalog-neutral (both/unmapped).`
);

console.log(`\nGenerating ${resources.length} resources (${totalOps} operations) to ${outDir}/`);
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

for (const r of resources) {
  writeFileSync(join(outDir, `${r.snakeName}.ts`), generateResourceFile(r));
}

writeFileSync(join(outDir, "registry.ts"), generateRegistry(resources));
writeFileSync(join(outDir, "docs-operations.ts"), generateDocsOperations(resources));
writeFileSync(join(outDir, ".openapi-source-sha"), `${SOURCE_SHA}\n`);
const withSamples = totalOps - unmapped.length;
console.log(`Done. Generated ${resources.length} resource files + registry.ts + docs-operations.ts`);
console.log(`Code samples available for ~${withSamples}/${totalOps} operations (${unmapped.length} unmapped in specs).`);
