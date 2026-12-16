/**
 * Command words spelled another way: `voidInvoice`, `void_invoice` and
 * `itemPrice` name the commands `void-invoice` and `item-price`. `docs` uses
 * the same rule (`matchName`) through `operation-names.ts`.
 *
 * Only the spelling changes, never which command runs: a word is rewritten
 * only when it matches no command as typed and its kebab-case form does.
 * Unknown words are left alone, so Commander still reports them.
 */
import type { Command } from "commander";

/** `voidInvoice`, `void_invoice`, `VOID_INVOICE` → `void-invoice`. */
export function toCommandWord(word: string): string {
  return word.replace(/([a-z0-9])([A-Z])/g, "$1-$2").replace(/_/g, "-").toLowerCase();
}

function byName(cmd: Command, name: string): Command | undefined {
  return cmd.commands.find((c) => c.name() === name || c.aliases().includes(name));
}

/**
 * The one naming rule for commands and docs: a name as typed, else its
 * kebab-case spelling. `lookup` says what a name refers to, if anything.
 */
export function matchName<T>(input: string, lookup: (name: string) => T | undefined): T | undefined {
  const exact = lookup(input);
  if (exact !== undefined) return exact;
  const word = toCommandWord(input);
  return word === input ? undefined : lookup(word);
}

/** The subcommand of `cmd` that `token` names, as typed or in kebab-case. */
export function findSubcommand(cmd: Command, token: string): Command | undefined {
  return matchName(token, (name) => byName(cmd, name));
}

/** Whether `flag` is an option of `cmd` or an ancestor that takes a value. */
function takesValue(cmd: Command, flag: string): boolean {
  for (let c: Command | null = cmd; c; c = c.parent) {
    const option = c.options.find((o) => o.long === flag || o.short === flag);
    if (option) return option.required || option.optional;
  }
  return false;
}

/**
 * Rewrite the command words in user arguments to their registered spelling.
 * Walks subcommands from the root; stops at the first word that is not a
 * command, so ids, values and unknown names pass through unchanged.
 */
export function normalizeCommandWords(program: Command, args: readonly string[]): string[] {
  const out = [...args];
  let cmd = program;
  for (let i = 0; i < out.length; i++) {
    const token = out[i]!;
    if (token === "--") break;
    if (token.startsWith("-")) {
      if (!token.includes("=") && takesValue(cmd, token)) i++;
      continue;
    }
    const next = findSubcommand(cmd, token);
    if (!next) break;
    if (!byName(cmd, token)) out[i] = toCommandWord(token);
    cmd = next;
  }
  return out;
}

/** Install after registering commands: every parse sees registered spellings. */
export function configureCommandNames(program: Command): void {
  const parse = program.parseAsync.bind(program);
  program.parseAsync = async (argv, options) => {
    const args = argv ?? process.argv;
    const skip = options?.from === "user" ? 0 : options?.from === "electron" ? 1 : 2;
    return parse([...args.slice(0, skip), ...normalizeCommandWords(program, args.slice(skip))], options);
  };
}
