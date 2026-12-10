import { join } from "node:path";

import { DEFAULT_ALIAS_NAME, configHome, detectShellTarget, platform, shellFilesFor, shellTargetFor, sourceHint } from "../alias.js";
import { userHome } from "../config/user-home.js";
import { humanLog, jsonResult } from "../output.js";
import {
  atomicWrite,
  powershellQuote,
  readIfExists,
  removeOwnedLines,
  shellQuote,
  upsertOwnedLine,
} from "../shell-profile.js";
import { paint } from "../ui/color.js";
import { SHELLS } from "./resolve.js";
import { completionScript, type Shell } from "./scripts.js";

/**
 * `chargebee completion install | remove | refresh`.
 *
 * install writes the script to a file and adds one marked line that loads it
 * to the shell's startup file (fish needs no line: it autoloads its
 * completions folder). A file, not `source <(chargebee completion zsh)`, so a
 * new terminal never has to start the CLI. Completions themselves never go
 * stale (each Tab asks the installed CLI); only the script file is a copy, so
 * `chargebee update`, the installers and npm's postinstall call refresh,
 * which rewrites copies that are already installed and nothing else.
 */

/** Ends the line we add to a startup file; how install finds it again and remove finds it at all. */
export const COMPLETION_LINE_MARKER = "# chargebee-cli completion";

/** In every script file we write; refresh and remove touch only files that carry it. */
const SCRIPT_MARKER = "# chargebee-cli completion script";
const SCRIPT_HEADER =
  `${SCRIPT_MARKER}: written by \`chargebee completion install\`, kept current by ` +
  "`chargebee update`, removed by `chargebee completion remove`. Edits here are overwritten.";

export interface InstalledFile {
  shell: Shell;
  file: string;
}

function completionDir(): string {
  return join(userHome(), ".chargebee", "cli", "completion");
}

function fishCompletionsDir(): string {
  return join(configHome(), "fish", "completions");
}

/**
 * The files install writes for `shell`. zsh's must be named `_chargebee` so
 * compinit can autoload it from fpath. fish autoloads `completions/<command>.fish`
 * only for that command, so `cb` gets its own file declaring that it wraps chargebee.
 */
export function scriptFiles(shell: Shell): Array<{ file: string; content: string }> {
  switch (shell) {
    case "zsh":
      return [{ file: join(completionDir(), "_chargebee"), content: withHeader(shell, completionScript(shell)) }];
    case "bash":
      return [{ file: join(completionDir(), "chargebee.bash"), content: withHeader(shell, completionScript(shell)) }];
    case "powershell":
      return [{ file: join(completionDir(), "chargebee.ps1"), content: withHeader(shell, completionScript(shell)) }];
    case "fish":
      return [
        { file: join(fishCompletionsDir(), "chargebee.fish"), content: withHeader(shell, completionScript(shell)) },
        {
          file: join(fishCompletionsDir(), `${DEFAULT_ALIAS_NAME}.fish`),
          content: `${SCRIPT_HEADER}\ncomplete -c ${DEFAULT_ALIAS_NAME} --wraps chargebee\n`,
        },
      ];
  }
}

/** zsh's first line must stay `#compdef chargebee`, so the header goes after it. */
function withHeader(shell: Shell, script: string): string {
  if (shell !== "zsh") return `${SCRIPT_HEADER}\n${script}`;
  const nl = script.indexOf("\n");
  return `${script.slice(0, nl + 1)}${SCRIPT_HEADER}\n${script.slice(nl + 1)}`;
}

/** Git Bash and MSYS zsh read a Windows path more reliably with forward slashes. */
function posixPath(file: string): string {
  return platform() === "win32" ? file.replace(/\\/g, "/") : file;
}

/**
 * The startup-file line that loads the script, or null for fish. Each line
 * does nothing when the script is gone, so a deleted ~/.chargebee never
 * breaks a new shell.
 *
 * zsh: when compinit has already run (oh-my-zsh, prezto, a distro's
 * /etc/zsh/zshrc, the user's own), compdef exists and the script is sourced.
 * When it hasn't (stock macOS zsh), the line puts the folder on fpath and
 * starts zsh's completion system, which autoloads `_chargebee` from there;
 * `-i` skips compaudit's question about insecure folders instead of asking
 * at every shell start.
 */
export function startupLine(shell: Shell, scriptFile: string): string | null {
  switch (shell) {
    case "zsh": {
      const file = shellQuote(posixPath(scriptFile));
      const dir = shellQuote(posixPath(completionDir()));
      return (
        `if [[ -r ${file} ]]; then if (( $+functions[compdef] )); then source ${file}; ` +
        `else fpath=(${dir} $fpath); autoload -Uz compinit && compinit -i; fi; fi  ${COMPLETION_LINE_MARKER}`
      );
    }
    case "bash": {
      const file = shellQuote(posixPath(scriptFile));
      return `if [ -r ${file} ]; then . ${file}; fi  ${COMPLETION_LINE_MARKER}`;
    }
    case "powershell": {
      const file = powershellQuote(scriptFile);
      return `if (Test-Path -LiteralPath ${file}) { . ${file} }  ${COMPLETION_LINE_MARKER}`;
    }
    case "fish":
      return null;
  }
}

function isOwnedLine(line: string): boolean {
  return line.includes(COMPLETION_LINE_MARKER);
}

function isOwnedScript(content: string): boolean {
  return content.includes(SCRIPT_MARKER);
}

/** `explicit` validated, else the running shell (as `alias` detects it), else null. */
export function resolveShell(explicit?: string): Shell | null {
  if (explicit !== undefined) {
    if (!(SHELLS as readonly string[]).includes(explicit)) {
      throw new Error(`Unknown shell "${explicit}". Use one of: ${SHELLS.join(", ")}.`);
    }
    return explicit as Shell;
  }
  return detectShellTarget()?.shell ?? null;
}

function printUnsupportedShell(): void {
  jsonResult({ supported: false, instruction: "chargebee completion <shell>" });
  humanLog("  Could not detect a supported shell (bash, zsh, fish, PowerShell).");
  humanLog(`  Pass one: chargebee completion install --shell <${SHELLS.join("|")}>`);
}

/** Write `content` unless the file already holds it; refuses a file someone else wrote. */
async function writeScript(file: string, content: string): Promise<boolean> {
  const existing = await readIfExists(file);
  if (existing === content) return false;
  if (existing !== null && !isOwnedScript(existing)) {
    throw new Error(
      `  ${file} already exists and was not written by the Chargebee CLI.\n` +
        "  Move it aside, then run chargebee completion install again.",
    );
  }
  await atomicWrite(file, content);
  return true;
}

export interface InstallResult {
  shell: Shell;
  script: string;
  profile: string | null;
  changed: boolean;
}

export async function installCompletion(explicitShell?: string): Promise<InstallResult | null> {
  const shell = resolveShell(explicitShell);
  if (!shell) {
    printUnsupportedShell();
    return null;
  }

  const files = scriptFiles(shell);
  // Created like the CLI's own config folder (owner-only), in case this is the first thing to create it.
  const { mkdir } = await import("node:fs/promises");
  await mkdir(completionDir(), { recursive: true, mode: 0o700 });
  let changed = false;
  for (const { file, content } of files) {
    if (await writeScript(file, content)) changed = true;
  }

  const script = files[0].file;
  const line = startupLine(shell, script);
  const profile = line ? shellTargetFor(shell).file : null;
  if (line && profile) {
    if ((await upsertOwnedLine(profile, isOwnedLine, line)) !== "unchanged") changed = true;
  }

  const result: InstallResult = { shell, script, profile, changed };
  jsonResult({ ...result });
  if (!changed) {
    humanLog(`  Tab completion for ${shell} is already on (${script})`);
    return result;
  }
  humanLog(`  ${paint("32", "✔")}  Turned on Tab completion for ${shell}`);
  humanLog(`    Script: ${script}`);
  if (profile) humanLog(`    Loaded from: ${profile}`);
  if (profile) humanLog(`  Run: ${sourceHint(shell, profile)}`);
  else humanLog("  Open a new fish shell to use it.");
  return result;
}

export interface RemoveResult {
  shell: Shell;
  removed: boolean;
}

export async function removeCompletion(explicitShell?: string): Promise<RemoveResult | null> {
  const shell = resolveShell(explicitShell);
  if (!shell) {
    printUnsupportedShell();
    return null;
  }

  const { unlink } = await import("node:fs/promises");
  const removedFiles: string[] = [];
  for (const { file } of scriptFiles(shell)) {
    const existing = await readIfExists(file);
    if (existing === null || !isOwnedScript(existing)) continue;
    await unlink(file);
    removedFiles.push(file);
  }

  const profiles: string[] = [];
  if (startupLine(shell, "") !== null) {
    for (const file of shellFilesFor(shell)) {
      if (await removeOwnedLines(file, isOwnedLine)) profiles.push(file);
    }
  }

  const removed = removedFiles.length > 0 || profiles.length > 0;
  jsonResult({ shell, removed, files: removedFiles, profile: profiles[0] ?? null });
  if (!removed) {
    humanLog(`  Tab completion for ${shell} is not installed`);
  } else {
    humanLog(`  ${paint("32", "✔")}  Turned off Tab completion for ${shell}`);
    for (const file of removedFiles) humanLog(`    Deleted: ${file}`);
    for (const profile of profiles) humanLog(`    Removed its line from: ${profile}`);
    humanLog("  Open a new terminal for it to take effect.");
  }
  return { shell, removed };
}

export interface RefreshedFile extends InstalledFile {
  changed: boolean;
}

/**
 * Rewrite every script that install wrote earlier, for any shell, with this
 * version's text. Never creates a file and never edits a startup file, so it
 * is safe to run after every update, interactive or not.
 */
export async function refreshCompletion(): Promise<RefreshedFile[]> {
  const out: RefreshedFile[] = [];
  for (const shell of SHELLS) {
    for (const { file, content } of scriptFiles(shell)) {
      let existing: string | null;
      try {
        existing = await readIfExists(file);
      } catch {
        continue;
      }
      if (existing === null || !isOwnedScript(existing)) continue;
      const changed = existing !== content;
      if (changed) await atomicWrite(file, content);
      out.push({ shell, file, changed });
    }
  }
  jsonResult({ refreshed: out });
  if (out.length === 0) humanLog("  No installed completion scripts to refresh.");
  for (const r of out) humanLog(`  ${r.changed ? "Updated" : "Up to date"}: ${r.file}`);
  return out;
}
