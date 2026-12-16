import type { Command } from "commander";
import { gapHint } from "../lib/feedback/hint.js";
import { diagnostic, exitCommand, jsonResult } from "../lib/output.js";
import { setCommandGroup } from "./help.js";
import {
  type Catalog,
  fetchOperation,
  parseDocsPath,
  fetchResource,
  listOperations,
  listResources,
  stripControlChars,
} from "../lib/docs/index.js";

const OFFLINE_MSG =
  "Could not reach apidocs.chargebee.com and no cached copy is available. Check your network and try again.";

export function registerDocsCommand(program: Command): void {
  const docs = program
    .command("docs [resource] [operation]")
    .description("Browse live API documentation for all resources and operations")
    .option("--pc-version <version>", "Product Catalog of the pages: v2 (default) or v1")
    .action(async (resourceArg: string | undefined, operationArg: string | undefined, opts: { pcVersion?: string }) => {
      if (opts.pcVersion !== undefined && opts.pcVersion !== "v1" && opts.pcVersion !== "v2") {
        diagnostic(`error: --pc-version must be v1 or v2, not "${opts.pcVersion}"`);
        exitCommand(1);
      }
      let resource = resourceArg;
      let operation = operationArg;
      let pathCatalog: Catalog | undefined;
      // A page path or URL as one word: `subscriptions/subscription-object`, a pasted docs link.
      if (resource && operation === undefined && resource.includes("/")) {
        ({ resource, operation, catalog: pathCatalog } = parseDocsPath(resource));
      }
      const catalog: Catalog = (opts.pcVersion as Catalog | undefined) ?? pathCatalog ?? "v2";
      // Docs names resolve through the command tree, exactly as the commands do.
      const root = docs.parent!;
      if (!resource) {
        const resources = await listResources();
        if (resources.length === 0) {
          diagnostic(OFFLINE_MSG);
          exitCommand(1);
        }
        if (jsonResult({ resources })) return;
        process.stdout.write(formatResourceList(resources));
        return;
      }

      if (!operation) {
        const res = await fetchResource(root, resource, catalog);
        if (!res.ok) {
          if (res.reason === "offline") diagnostic(OFFLINE_MSG);
          else if (res.reason === "no_page") noPage(res.command);
          else if (res.reason === "other_catalog") otherCatalog(res.command, res.catalog);
          else
            notFound(`Unknown resource: "${resource}". Run 'chargebee docs' to see all resources.`);
          exitCommand(1);
        } else {
          const ops = await listOperations(root, resource, catalog);
          if (jsonResult({ resource, body: stripControlChars(res.body).trimEnd(), operations: ops, source: res.url })) return;
          process.stdout.write(stripControlChars(res.body).trimEnd());
          if (ops.length > 0) {
            process.stdout.write(`\n\nOperations (${ops.length}):\n`);
            for (const op of ops) process.stdout.write(`  ${op}\n`);
            process.stdout.write(`\nUsage: chargebee docs ${resource} <operation>${catalog === "v1" ? " --pc-version v1" : ""}\n`);
          }
          process.stdout.write(`\nSource: ${res.url}\n`);
        }
        return;
      }

      const op = await fetchOperation(root, resource, operation, catalog);
      if (!op.ok) {
        if (op.reason === "offline") {
          diagnostic(OFFLINE_MSG);
        } else if (op.reason === "no_page") {
          noPage(op.command);
        } else if (op.reason === "other_catalog") {
          otherCatalog(op.command, op.catalog);
        } else if (op.reason === "ambiguous") {
          diagnostic(
            `Multiple documentation pages match "${resource} ${operation}": ${op.matches?.join(", ")}. Use an exact Docs slug.`
          );
        } else if (op.operations) {
          notFound(`Unknown operation "${operation}" for resource "${resource}". Available: ${formatOpHint(op.operations)}`);
        } else {
          notFound(`Unknown resource: "${resource}". Run 'chargebee docs' to see all resources.`);
        }
        exitCommand(1);
      } else {
        if (jsonResult({ resource, operation, ...(op.matched ? { matched: op.matched } : {}), body: stripControlChars(op.body).trimEnd(), source: op.url })) return;
        // A name the CLI doesn't know matched the closest page: say which, so a wrong guess is visible.
        if (op.matched) diagnostic(`No operation "${operation}"; showing the closest page, "${op.matched}".`);
        process.stdout.write(stripControlChars(op.body).trimEnd());
        process.stdout.write(`\n\nSource: ${op.url}\n`);
      }
    });

  setCommandGroup(docs, "core");
}

/** A resource or operation the CLI has, with no docs page: point at what does document it. */
function noPage(command: string): void {
  const sample = command.includes(" ") ? `, or 'chargebee ${command} --code-sample <language>' for an SDK call` : "";
  diagnostic(`The docs have no page for "${command}". Run 'chargebee ${command} --help' for its arguments${sample}.`);
  diagnostic(gapHint().trimEnd());
}

/** A resource or operation of one catalog, asked for in the other: name the flag that shows it. */
function otherCatalog(command: string, catalog: Catalog): void {
  const [mine, flag] = catalog === "v1" ? ["1.0", " --pc-version v1"] : ["2.0", ""];
  diagnostic(`"${command}" is in Product Catalog ${mine} only. Run 'chargebee docs ${command}${flag}'.`);
}

/** A docs name that doesn't exist: say so, then invite a report (or flag an old skill). */
function notFound(message: string): void {
  diagnostic(message);
  diagnostic(gapHint().trimEnd());
}

function formatResourceList(resources: string[]): string {
  const lines = ["Available API resources:\n"];
  for (const r of resources) lines.push(`  ${r}`);
  lines.push(`\n  ${resources.length} resources total`);
  lines.push("\nUsage: chargebee docs <resource> [operation]");
  return `${lines.join("\n")}\n`;
}

function formatOpHint(ops: string[]): string {
  return ops.length > 10
    ? `${ops.slice(0, 10).join(", ")}, ... (${ops.length} total)`
    : ops.join(", ");
}
