import type { Command, Option } from "commander";

import { getCommandGroup } from "../../commands/help.js";
import { CANONICAL_LANGUAGES } from "../codesample/index.js";
import { listProfileNames } from "../config/profiles.js";
import { REGIONS } from "../config/region.js";
import { listEntries } from "../open/index.js";
import { completeDataWord, operationParams } from "./data-keys.js";
import { Directive, type Candidate, type CompletionResult } from "./types.js";

export const SHELLS = ["zsh", "bash", "fish", "powershell"] as const;

/**
 * zsh and bash pass words as typed, quotes included (`'billing_address[fi`).
 * Match on the unquoted text; the shell keeps the user's quote around what it inserts.
 */
export function unquote(word: string): string {
  const quote = word[0];
  if (quote !== "'" && quote !== '"') return word;
  return word.length > 1 && word.endsWith(quote) ? word.slice(1, -1) : word.slice(1);
}

/** Words after the program name, as the shell sends them; the last one is the word being completed ("" after a space). */
export function resolveCompletion(program: Command, words: readonly string[]): CompletionResult {
  const current = words.length ? unquote(words[words.length - 1]!) : "";
  const state = scan(program, words.slice(0, -1).map(unquote));
  return complete(program, state, current);
}

interface ScanState {
  cmd: Command;
  /** Positional values given to `cmd` so far. */
  positionals: string[];
  /** Option whose value comes next (`--use-profile <TAB>`). */
  pendingValue?: Option;
  /** Variadic option still taking values (`-d a=1 <TAB>`). */
  variadic?: Option;
  /** After the implicit `help` command: complete the parent's subcommands. */
  helpFor?: Command;
  afterDoubleDash: boolean;
}

function scopeOf(cmd: Command): Command[] {
  const chain: Command[] = [];
  for (let c: Command | null = cmd; c; c = c.parent) chain.push(c);
  return chain;
}

function findOption(cmd: Command, token: string): Option | undefined {
  for (const c of scopeOf(cmd)) {
    const option = c.options.find((o) => o.long === token || o.short === token);
    if (option) return option;
  }
  return undefined;
}

function takesValue(option: Option): boolean {
  return option.required || option.optional;
}

function findSubcommand(cmd: Command, name: string): Command | undefined {
  return cmd.commands.find((c) => c.name() === name || c.aliases().includes(name));
}

function scan(program: Command, prior: readonly string[]): ScanState {
  const state: ScanState = { cmd: program, positionals: [], afterDoubleDash: false };
  for (const token of prior) {
    if (state.afterDoubleDash) {
      state.positionals.push(token);
      continue;
    }
    if (state.pendingValue) {
      const option = state.pendingValue;
      state.pendingValue = undefined;
      if (!(option.optional && token.startsWith("-"))) {
        if (option.variadic) state.variadic = option;
        continue;
      }
    }
    if (token === "--") {
      state.afterDoubleDash = true;
      state.variadic = undefined;
      continue;
    }
    if (token.startsWith("-") && token !== "-") {
      state.variadic = undefined;
      const eq = token.indexOf("=");
      const option = findOption(state.cmd, eq === -1 ? token : token.slice(0, eq));
      if (option && takesValue(option) && eq === -1) state.pendingValue = option;
      else if (option?.variadic && eq !== -1) state.variadic = option;
      continue;
    }
    if (state.variadic) continue;
    if (state.helpFor) {
      state.positionals.push(token);
      continue;
    }
    if (state.positionals.length === 0 && state.cmd.commands.length > 0) {
      const sub = findSubcommand(state.cmd, token);
      if (sub) {
        state.cmd = sub;
        continue;
      }
      if (token === "help") {
        state.helpFor = state.cmd;
        continue;
      }
    }
    state.positionals.push(token);
  }
  return state;
}

function byPrefix(candidates: Candidate[], prefix: string): Candidate[] {
  const seen = new Set<string>();
  return candidates.filter((c) => {
    if (!c.value.startsWith(prefix) || seen.has(c.value)) return false;
    seen.add(c.value);
    return true;
  });
}

function done(candidates: Candidate[], current: string, directive: number = Directive.NoFileComp): CompletionResult {
  return { candidates: byPrefix(candidates, current), directive };
}

/** Visible subcommands; a legacy alias only when the typed prefix matches it and not the canonical name. */
function subcommandCandidates(cmd: Command, current: string): Candidate[] {
  const out: Candidate[] = [];
  for (const sub of cmd.createHelp().visibleCommands(cmd)) {
    out.push({ value: sub.name(), description: sub.description() });
    if (current && !sub.name().startsWith(current)) {
      for (const alias of sub.aliases()) {
        out.push({ value: alias, description: `${sub.description()} (alias of ${sub.name()})` });
      }
    }
  }
  return out;
}

/** The command's own visible options, plus its ancestors' (the root's --json and --use-profile), without their --help/--version. */
function optionCandidates(cmd: Command, current: string): Candidate[] {
  const out: Candidate[] = [];
  const add = (option: Option) => {
    if (option.long) out.push({ value: option.long, description: option.description });
    if (option.short && !current.startsWith("--")) out.push({ value: option.short, description: option.description });
  };
  for (const option of cmd.createHelp().visibleOptions(cmd)) add(option);
  for (let parent = cmd.parent; parent; parent = parent.parent) {
    for (const option of parent.options) {
      if (option.hidden || option.long === "--version" || option.long === "--help") continue;
      add(option);
    }
  }
  return out;
}

function commandPath(cmd: Command): string {
  const names: string[] = [];
  for (let c: Command | null = cmd; c?.parent; c = c.parent) names.unshift(c.name());
  return names.join(" ");
}

function isGeneratedOperation(cmd: Command): boolean {
  return !!cmd.parent && getCommandGroup(cmd.parent) === "resource";
}

const names = (values: readonly string[], description?: string): Candidate[] =>
  values.map((value) => ({ value, description }));

const profiles = (): Candidate[] => names(listProfileNames(), "profile");

/** Values for an option, by its long name. Nothing here touches the network, the keychain or a prompt. */
function optionValues(cmd: Command, option: Option, current: string): CompletionResult {
  if (option.argChoices?.length) return done(names(option.argChoices), current);
  switch (option.long) {
    case "--use-profile":
      return done(profiles(), current);
    case "--code-sample":
      return done([...names(CANONICAL_LANGUAGES), { value: "list", description: "show every supported language" }], current);
    case "--region":
      return done(names(REGIONS), current);
    case "--channel":
      return done(names(["stable", "beta"]), current);
    case "--path":
      return { candidates: [], directive: Directive.FilterDirs };
    case "--data": {
      const params = isGeneratedOperation(cmd) ? operationParams(cmd.parent!.name(), cmd.name()) : undefined;
      if (!params) return done([], current);
      const result = completeDataWord(params, current);
      const directive = Directive.NoFileComp | (result.noSpace ? Directive.NoSpace : 0);
      return done(result.candidates, current, directive);
    }
    default:
      return done([], current);
  }
}

function resourceCandidates(program: Command): Candidate[] {
  return program.commands
    .filter((c) => getCommandGroup(c) === "resource")
    .map((c) => ({ value: c.name(), description: c.description() }));
}

/** Values for positional arguments of hand-written commands. */
function positionalValues(program: Command, state: ScanState, current: string): CompletionResult {
  const { cmd, positionals } = state;
  const args = cmd.registeredArguments;
  const index = positionals.length;
  const arg = index < args.length ? args[index] : args[args.length - 1]?.variadic ? args[args.length - 1] : undefined;
  if (!arg) return done([], current);
  if (arg.argChoices?.length) return done(names(arg.argChoices), current);

  switch (`${commandPath(cmd)} ${arg.name()}`) {
    case "auth switch profile":
    case "auth remove name":
    case "auth rename old":
      return done(profiles(), current);
    case "docs resource":
      return done(resourceCandidates(program), current);
    case "docs operation": {
      const resource = findSubcommand(program, positionals[0] ?? "");
      if (!resource || getCommandGroup(resource) !== "resource") return done([], current);
      return done(resource.commands.map((c) => ({ value: c.name(), description: c.description() })), current);
    }
    case "open shortcut":
      return done(listEntries().map((e) => ({ value: e.shortcut, description: e.description })), current);
    case "alias action":
      return done(names(["set", "remove", "show"]), current);
    case "completion shell":
      return done(names(SHELLS), current);
    default:
      return done([], current);
  }
}

function complete(program: Command, state: ScanState, current: string): CompletionResult {
  if (state.afterDoubleDash) return done([], current);
  if (state.pendingValue) return optionValues(state.cmd, state.pendingValue, current);

  if (current.startsWith("-")) {
    const eq = current.indexOf("=");
    if (eq !== -1) {
      const option = findOption(state.cmd, current.slice(0, eq));
      if (!option || !takesValue(option)) return done([], current);
      return optionValues(state.cmd, option, current.slice(eq + 1));
    }
    return done(optionCandidates(state.cmd, current), current);
  }
  if (state.variadic) return optionValues(state.cmd, state.variadic, current);

  if (state.helpFor) {
    return state.positionals.length === 0 ? done(subcommandCandidates(state.helpFor, current), current) : done([], current);
  }
  if (state.positionals.length === 0 && state.cmd.commands.length > 0) {
    const subcommands = subcommandCandidates(state.cmd, current);
    // A command that also takes its own argument (`completion [shell]`) offers both.
    if (state.cmd.registeredArguments.length === 0) return done(subcommands, current);
    return done([...subcommands, ...positionalValues(program, state, current).candidates], current);
  }
  return positionalValues(program, state, current);
}
