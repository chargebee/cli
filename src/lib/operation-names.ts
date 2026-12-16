/**
 * Which API operation a resource and operation name refer to, for commands
 * and docs alike. Names resolve through the command tree with the same
 * `findSubcommand` that runs a command, so a command's names, aliases (old
 * spellings, operation IDs such as `void-an-invoice`) and spellings
 * (`voidInvoice`) are declared once, on the command. The generated map only
 * gives a command's operation IDs by its registered name. Nothing here
 * guesses: a name that matches no operation returns undefined, and only
 * `docs` may then look for a close page.
 */
import type { Command } from "commander";
import { docsOperationIds } from "../commands/generated/docs-operations.js";
import { findSubcommand } from "./command-names.js";

export interface OperationIds {
  /** Product Catalog 1.0 operation ID, or "" when the operation has none. */
  v1: string;
  /** Product Catalog 2.0 operation ID, or "" when the operation has none. */
  v2: string;
}

export interface OperationIdentity {
  /** CLI resource name, e.g. `item-price`. */
  resource: string;
  /** The command's registered name, e.g. `void-invoice` for `void-an-invoice`. */
  command: string;
  ids: OperationIds;
}

const has = (object: object, key: string): boolean => Object.prototype.hasOwnProperty.call(object, key);

/** The API resource command a name refers to (`itemPrice`, `item_price` → `item-price`); not `auth` or `docs`. */
function resourceCommand(root: Command, name: string): Command | undefined {
  const command = findSubcommand(root, name);
  return command && has(docsOperationIds, command.name()) ? command : undefined;
}

/** The CLI resource a name refers to. */
export function resolveApiResource(root: Command, name: string): string | undefined {
  return resourceCommand(root, name)?.name();
}

/** The operation a resource and operation name refer to. */
export function resolveApiOperation(root: Command, resourceName: string, operationName: string): OperationIdentity | undefined {
  const resource = resourceCommand(root, resourceName);
  const command = resource && findSubcommand(resource, operationName);
  if (!resource || !command) return undefined;
  const operations = docsOperationIds[resource.name()]!;
  if (!has(operations, command.name())) return undefined; // a built-in subcommand such as `event replay`
  return { resource: resource.name(), command: command.name(), ids: operations[command.name()]! };
}

/** A resource's operations by registered name, sorted, each with its operation IDs. */
export function apiOperations(resource: string): Array<{ command: string; ids: OperationIds }> {
  const operations = has(docsOperationIds, resource) ? docsOperationIds[resource]! : {};
  return Object.keys(operations).sort().map((command) => ({ command, ids: operations[command]! }));
}
