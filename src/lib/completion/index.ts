import type { Command } from "commander";

import { resolveCompletion } from "./resolve.js";
import { Directive } from "./types.js";

/** `chargebee complete -- <words>`: the request every completion script sends on Tab. */
export function isCompletionRequest(argv: readonly string[]): boolean {
  return argv[2] === "complete" && argv[3] === "--";
}

function clean(text: string): string {
  return text.replace(/[\t\r\n]+/g, " ").trim();
}

/**
 * The response body: one `value<TAB>description` line per candidate, then
 * `:<directive>`. Never throws: any failure answers `:1` (Error), so the
 * shell shows nothing instead of a stack trace.
 */
export function completionResponse(buildProgram: () => Command, words: readonly string[]): string {
  try {
    const { candidates, directive } = resolveCompletion(buildProgram(), words);
    const lines = candidates.map((c) => (c.description ? `${c.value}\t${clean(c.description)}` : c.value));
    lines.push(`:${directive}`);
    return `${lines.join("\n")}\n`;
  } catch {
    return `:${Directive.Error}\n`;
  }
}
