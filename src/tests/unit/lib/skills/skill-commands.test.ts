import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Command } from "commander";

import { buildProgram } from "../../../../program.js";

/**
 * The bundled skill is the manual agents follow. A command it names that the
 * CLI doesn't have (as `chargebee configure status` once was) sends every agent
 * into an error, so each `chargebee …` command in the skill files must resolve
 * in the real command tree, flags included.
 */

const CONTENT = join(import.meta.dir, "../../../../lib/skills/content");
const SKILL_FILES = [
  "SKILL.md",
  "references/commands.md",
  "references/workflows.md",
  "references/composability.md",
];

interface Mention {
  file: string;
  line: number;
  text: string;
}

/** Split a command line into words, keeping quoted strings whole. */
export function shellWords(line: string): string[] {
  const words: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let started = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started) words.push(cur);
      cur = "";
      started = false;
    } else {
      cur += ch;
      started = true;
    }
  }
  if (started) words.push(cur);
  return words;
}

/** The `chargebee …` commands in one shell line: split at pipes, `&&`, `||`, `;`, redirects and comments. */
function commandsInLine(line: string): string[] {
  const out: string[] = [];
  const cleaned = line.replace(/^\s*\$\s+/, "").replace(/\s#\s.*$/, "");
  for (const segment of cleaned.split(/\|\||&&|\||;/)) {
    const words = shellWords(segment.replace(/\s(?:<<|>>|>|<|2>).*$/, ""));
    while (words.length && /^[A-Z_][A-Z0-9_]*=/.test(words[0])) words.shift(); // VAR=value chargebee …
    if (words[0] === "chargebee") out.push(words.join(" "));
  }
  return out;
}

/** Every `chargebee …` command named in a markdown file: in fenced blocks (heredoc bodies skipped) and in inline code. */
export function commandMentions(file: string, markdown: string): Mention[] {
  const mentions: Mention[] = [];
  let fence = false;
  let heredoc: string | null = null;
  markdown.split("\n").forEach((raw, i) => {
    const line = i + 1;
    if (/^\s*```/.test(raw)) {
      fence = !fence;
      heredoc = null;
      return;
    }
    if (heredoc) {
      if (raw.trim() === heredoc) heredoc = null;
      return;
    }
    if (fence) {
      for (const text of commandsInLine(raw)) mentions.push({ file, line, text });
      const tag = raw.match(/<<-?\s*'?"?([A-Za-z_]+)'?"?/);
      if (tag) heredoc = tag[1];
      return;
    }
    for (const m of raw.matchAll(/`(chargebee(?:\s[^`]*)?)`/g)) {
      for (const alt of alternatives(m[1])) {
        for (const text of commandsInLine(alt)) mentions.push({ file, line, text });
      }
    }
  });
  return mentions;
}

/** Table cells write choices as `a\|b`: `skills add\|list` is `skills add` and `skills list`. */
export function alternatives(text: string): string[] {
  const words = text.split(" ");
  const i = words.findIndex((w) => w.includes("\\|"));
  if (i === -1) return [text];
  return words[i].split("\\|").flatMap((choice) => alternatives([...words.slice(0, i), choice, ...words.slice(i + 1)].join(" ")));
}

/** A word standing for something the reader fills in: `<resource>`, `[id]`, `{id}`, `$VAR`, `…`. */
function isPlaceholder(word: string): boolean {
  return /[<>[\]{}$…]|\.\.\./.test(word) || /^[A-Z][A-Z_]+$/.test(word);
}

const ALWAYS_KNOWN = new Set(["-h", "--help", "-V", "--version"]);

function findOption(cmd: Command, flag: string) {
  for (let c: Command | null = cmd; c; c = c.parent) {
    const opt = c.options.find((o) => o.long === flag || o.short === flag);
    if (opt) return opt;
  }
  return undefined;
}

/** Why a command line doesn't resolve in the CLI, or null when it does. */
export function unresolved(program: Command, text: string): string | null {
  const words = shellWords(text).slice(1);
  let cmd = program;
  let leaf = cmd.commands.length === 0;
  // A placeholder in place of a command (`chargebee <resource> <operation>`) leaves no command to check flags against.
  let vague = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word === "-" || word === "--") continue;
    if (word.startsWith("-")) {
      const flag = word.split("=")[0];
      if (vague || isPlaceholder(flag) || ALWAYS_KNOWN.has(flag)) continue;
      const opt = findOption(cmd, flag);
      if (!opt) return `unknown option ${flag} for 'chargebee ${path(cmd)}'`.replace(/ '$/, "'");
      if ((opt.required || opt.optional) && !word.includes("=")) {
        // A variadic option (-d a=1 b=2) takes the rest of the words that aren't flags.
        if (opt.variadic) while (i + 1 < words.length && !words[i + 1].startsWith("-")) i++;
        else i++;
      }
      continue;
    }
    if (leaf || isPlaceholder(word)) {
      if (!leaf && cmd.commands.length > 0) vague = true;
      leaf = true;
      continue;
    }
    if (cmd === program && word === "help") {
      leaf = true;
      continue;
    }
    const sub = cmd.commands.find((c) => c.name() === word || c.aliases().includes(word));
    if (sub) {
      cmd = sub;
      leaf = sub.commands.length === 0;
      continue;
    }
    if (cmd.registeredArguments.length > 0) {
      leaf = true;
      continue;
    }
    return `unknown command '${word}' under 'chargebee${cmd === program ? "" : ` ${path(cmd)}`}'`;
  }
  return null;
}

function path(cmd: Command): string {
  const names: string[] = [];
  for (let c: Command | null = cmd; c?.parent; c = c.parent) names.unshift(c.name());
  return names.join(" ");
}

function allMentions(): Mention[] {
  return SKILL_FILES.flatMap((f) => commandMentions(f, readFileSync(join(CONTENT, f), "utf-8")));
}

describe("bundled skill names only real commands", () => {
  const program = buildProgram("0.0.0-test");

  it("every chargebee command and flag in the skill files exists", () => {
    const mentions = allMentions();
    expect(mentions.length).toBeGreaterThan(50);
    const broken = mentions
      .map((m) => ({ m, why: unresolved(program, m.text) }))
      .filter((x) => x.why)
      .map((x) => `${x.m.file}:${x.m.line}  ${x.m.text}  → ${x.why}`);
    expect(broken).toEqual([]);
  });

  it("covers every skill file", () => {
    const files = new Set(allMentions().map((m) => m.file));
    expect([...files].sort()).toEqual([...SKILL_FILES].sort());
  });
});

describe("skill command checker", () => {
  const program = buildProgram("0.0.0-test");

  it("rejects commands and flags the CLI doesn't have", () => {
    expect(unresolved(program, "chargebee configure status")).toBe("unknown command 'configure' under 'chargebee'");
    expect(unresolved(program, "chargebee status")).toBe("unknown command 'status' under 'chargebee'");
    expect(unresolved(program, "chargebee auth nope")).toBe("unknown command 'nope' under 'chargebee auth'");
    expect(unresolved(program, "chargebee customer void-invoice")).toBe("unknown command 'void-invoice' under 'chargebee customer'");
    expect(unresolved(program, "chargebee customer list --nope")).toBe("unknown option --nope for 'chargebee customer list'");
  });

  it("accepts real commands, aliases, placeholders, values and global flags", () => {
    for (const ok of [
      "chargebee",
      "chargebee --help",
      "chargebee auth status",
      "chargebee auth whoami",
      "chargebee docs customer create",
      "chargebee <resource> <operation> [id] -d key=value",
      "chargebee customer list --json",
      "chargebee --json customer list",
      "chargebee customer create -d first_name=Ada -d email=a@b.co --allow-write",
      "chargebee customer update cus_1 -d a=1 b=2 --code-sample nodejs",
      "chargebee customer list --use-profile prod",
      "chargebee feedback - --email you@example.com",
      "chargebee help customer",
    ]) {
      expect({ ok, why: unresolved(program, ok) }).toEqual({ ok, why: null });
    }
  });

  it("finds commands in fences, inline code, pipes and env prefixes, skipping heredoc bodies", () => {
    const md = [
      "Run `chargebee auth status` first, or `chargebee` alone.",
      "```bash",
      "$ CHARGEBEE_SITE=acme-test chargebee customer list --json | jq '.list' && chargebee docs",
      "chargebee feedback - <<'EOF'",
      "`chargebee made up` should not count",
      "EOF",
      "echo done # chargebee comment",
      "```",
      "Prose that says chargebee without code.",
    ].join("\n");
    expect(commandMentions("x.md", md)).toEqual([
      { file: "x.md", line: 1, text: "chargebee auth status" },
      { file: "x.md", line: 1, text: "chargebee" },
      { file: "x.md", line: 3, text: "chargebee customer list --json" },
      { file: "x.md", line: 3, text: "chargebee docs" },
      { file: "x.md", line: 4, text: "chargebee feedback -" },
    ]);
    expect(alternatives("chargebee skills add\\|list --json")).toEqual(["chargebee skills add --json", "chargebee skills list --json"]);
    expect(commandMentions("t.md", "| `chargebee alias set\\|show` | x |").map((m) => m.text)).toEqual(["chargebee alias set", "chargebee alias show"]);
    expect(shellWords(`chargebee feedback 'two words' "and more"`)).toEqual(["chargebee", "feedback", "two words", "and more"]);
  });
});
