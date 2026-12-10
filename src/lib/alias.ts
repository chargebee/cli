import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, win32 } from "node:path";

import { humanLog, jsonResult } from "./output.js";
import { atomicWrite, backupOnce, detectEol, powershellQuote, readIfExists, shellQuote } from "./shell-profile.js";
import { userHome } from "./config/user-home.js";
import { paint } from "./ui/color.js";

export const DEFAULT_ALIAS_NAME = "cb";

const MARKER_COMMENT = "# chargebee-cli alias";

export type ShellId = "bash" | "zsh" | "fish" | "powershell";

export interface ShellTarget {
  shell: ShellId;
  file: string;
}

export interface SetAliasOptions {
  /** Add the alias even though a foreign alias with the same name already exists. */
  force?: boolean;
}

let platformOverride: NodeJS.Platform | null = null;

/** TEST-ONLY: pretend to run on another platform. Pass null to restore. */
export function __setPlatformForTest(value: NodeJS.Platform | null): void {
  platformOverride = value;
}

/** The platform the shell helpers act for (tests can override it). */
export function platform(): NodeJS.Platform {
  return platformOverride ?? process.platform;
}

/**
 * Where (and in what shell's syntax) the alias would live, or null when the
 * running shell/platform isn't one we know how to write an alias for.
 */
export function detectShellTarget(): ShellTarget | null {
  // A POSIX $SHELL wins even on Windows (Git Bash / MSYS set it); PowerShell
  // is the fallback there when $SHELL is unset or unknown.
  const name = basename(process.env.SHELL ?? "").toLowerCase();
  if (name === "zsh" || name === "fish" || name === "bash") return shellTargetFor(name);
  if (platform() === "win32") return shellTargetFor("powershell");
  return null;
}

/** A directory from the environment, used only when absolute (as the XDG spec requires); else undefined. */
function envDir(name: string): string | undefined {
  const value = process.env[name];
  return value && isAbsolute(value) ? value : undefined;
}

/** Where fish and PowerShell on macOS/Linux keep their config: $XDG_CONFIG_HOME, else ~/.config. */
export function configHome(): string {
  return envDir("XDG_CONFIG_HOME") ?? join(userHome(), ".config");
}

/** The startup file `shell` reads, chosen the same way whether or not it is the running shell. */
export function shellTargetFor(shell: ShellId): ShellTarget {
  const home = userHome();
  switch (shell) {
    case "zsh":
      // zsh reads $ZDOTDIR/.zshrc instead of ~/.zshrc when ZDOTDIR is set.
      return { shell, file: join(envDir("ZDOTDIR") ?? home, ".zshrc") };
    case "fish":
      return { shell, file: join(configHome(), "fish", "conf.d", "chargebee.fish") };
    case "bash": {
      const bashrc = join(home, ".bashrc");
      if (platform() !== "darwin") return { shell, file: bashrc };
      // macOS Terminal opens a login shell, which reads only the first existing
      // login file, and ~/.bashrc only when that file loads it.
      const login = bashLoginFile(home);
      if (existsSync(login) && existsSync(bashrc) && loadsBashrc(login)) return { shell, file: bashrc };
      return { shell, file: login };
    }
    case "powershell":
      return { shell, file: powershellProfile(home) };
  }
}

/** The login file a macOS bash login shell reads: the first that exists, else a new ~/.bash_profile. */
function bashLoginFile(home: string): string {
  const existing = [".bash_profile", ".bash_login", ".profile"].map((f) => join(home, f)).find((f) => existsSync(f));
  return existing ?? join(home, ".bash_profile");
}

/**
 * `. ~/.bashrc` or `source ~/.bashrc` (also `$HOME/.bashrc`, `${HOME}/.bashrc`,
 * quoted or not) as a whole command word, so `~/.bashrc.local` does not count.
 */
const SOURCES_BASHRC = /(?:^|[\s;&|({])(?:\.|source)\s+["']?(?:~|\$HOME|\$\{HOME\})\/\.bashrc["']?(?=$|[\s;&|)}])/;

/**
 * True when `file` loads ~/.bashrc. Missing an unusual form only puts the line
 * in the login file, which login shells still read; a false match would not.
 */
function loadsBashrc(file: string): boolean {
  try {
    return readFileSync(file, "utf-8")
      .split(/\r?\n/)
      .some((line) => SOURCES_BASHRC.test(line.replace(/(^|\s)#.*/, "$1")));
  } catch {
    return false;
  }
}

/**
 * Every file `shell`'s line may be in. macOS bash has two: the rule above has
 * changed between releases, so removal checks both ~/.bashrc and the login file.
 */
export function shellFilesFor(shell: ShellId): string[] {
  const { file } = shellTargetFor(shell);
  if (shell !== "bash" || platform() !== "darwin") return [file];
  const home = userHome();
  return [...new Set([file, join(home, ".bashrc"), bashLoginFile(home)])];
}

/**
 * The PowerShell profile to write. An explicit CHARGEBEE_CLI_POWERSHELL_PROFILE
 * (the installer passes the running shell's $PROFILE) wins; otherwise
 * PowerShell 7's profile when pwsh is on PATH or its profile dir already
 * exists, else Windows PowerShell 5's.
 */
function powershellProfile(home: string): string {
  const explicit = process.env.CHARGEBEE_CLI_POWERSHELL_PROFILE;
  if (platform() !== "win32") {
    // PowerShell 7 on macOS/Linux keeps its profile under $XDG_CONFIG_HOME/powershell (~/.config by default).
    if (explicit && explicit.startsWith("/")) return explicit;
    return join(configHome(), "powershell", "Microsoft.PowerShell_profile.ps1");
  }
  if (explicit && win32.isAbsolute(explicit)) return explicit;
  const pwshDir = join(home, "Documents", "PowerShell");
  if (pwshOnPath() || existsSync(pwshDir)) {
    return join(pwshDir, "Microsoft.PowerShell_profile.ps1");
  }
  return join(home, "Documents", "WindowsPowerShell", "Microsoft.PowerShell_profile.ps1");
}

/**
 * Whether a `pwsh` executable (per PATHEXT) sits in any PATH entry; no process
 * is spawned. Extensions are matched lowercased, as the executable is named,
 * so the lookup behaves the same on case-sensitive filesystems.
 */
function pwshOnPath(): boolean {
  const exts = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean);
  for (const dir of (process.env.PATH ?? "").split(";").filter(Boolean)) {
    for (const ext of exts) {
      try {
        if (statSync(join(dir, `pwsh${ext.toLowerCase()}`)).isFile()) return true;
      } catch {
        // Not in this directory under this extension.
      }
    }
  }
  return false;
}

/** Whether `setAlias`/`removeAlias` know how to write an alias for the current shell. */
export function isAliasSupported(): boolean {
  return detectShellTarget() !== null;
}

function binaryPath(): string {
  const execName = basename(process.execPath).toLowerCase();
  if (execName.includes("node") || execName.includes("bun")) return "chargebee";
  return process.execPath;
}

function renderAliasLine(shell: ShellId, name: string, bin: string): string {
  switch (shell) {
    case "bash":
    case "zsh":
      return `alias ${name}=${shellQuote(bin)}  ${MARKER_COMMENT}`;
    case "fish":
      return `function ${name}; ${shellQuote(bin)} $argv; end  ${MARKER_COMMENT}`;
    case "powershell":
      return `Set-Alias ${name} ${powershellQuote(bin)}  ${MARKER_COMMENT}`;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether a line (owned or foreign) defines an alias/function named `name` for this shell. */
function definesName(shell: ShellId, trimmed: string, name: string): boolean {
  // Stop at the full name so `cb` does not match `cb-x`.
  const escaped = `${escapeRegExp(name)}(?![A-Za-z0-9_-])`;
  switch (shell) {
    case "bash":
    case "zsh":
      return trimmed.startsWith(`alias ${name}=`);
    case "fish":
      return (
        trimmed.startsWith(`alias ${name}=`) ||
        trimmed.startsWith(`alias ${name} `) ||
        new RegExp(`^function\\s+${escaped}`).test(trimmed)
      );
    case "powershell":
      return new RegExp(`^Set-Alias\\s+(-Name\\s+)?${escaped}`, "i").test(trimmed);
  }
}

function isOwnedLine(line: string): boolean {
  return line.includes(MARKER_COMMENT);
}

function manualInstructions(name: string): string {
  return `alias ${name}=${shellQuote(binaryPath())}`;
}

function printUnsupportedShell(name: string): void {
  jsonResult({ supported: false, instruction: manualInstructions(name) });
  humanLog("  Could not detect a supported shell (bash, zsh, fish, PowerShell).");
  humanLog(`  Add this to your shell's config yourself: ${manualInstructions(name)}`);
}

export function sourceHint(shell: ShellId, file: string): string {
  if (shell === "powershell") return `. "${file}"  (or open a new PowerShell window)`;
  return `source ${file}  (or open a new terminal)`;
}

export function validateAliasName(name: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error(
      "Alias name may contain only letters, numbers, underscores, and hyphens.",
    );
  }
}

export async function setAlias(
  name: string = DEFAULT_ALIAS_NAME,
  options: SetAliasOptions = {},
): Promise<void> {
  validateAliasName(name);
  const target = detectShellTarget();
  if (!target) {
    printUnsupportedShell(name);
    return;
  }

  const { file, shell } = target;
  const line = renderAliasLine(shell, name, binaryPath());
  const content = await readIfExists(file);
  const eol = content !== null ? detectEol(content) : "\n";
  const lines = content !== null ? content.split(/\r\n|\n/) : [];

  const ownedIdx = lines.findIndex((l) => isOwnedLine(l) && definesName(shell, l.trim(), name));
  const foreignIdx = lines.findIndex(
    (l, i) => i !== ownedIdx && !isOwnedLine(l) && definesName(shell, l.trim(), name),
  );

  if (ownedIdx !== -1 && lines[ownedIdx].trim() === line.trim()) {
    jsonResult({ name, file, shell, changed: false });
    humanLog(`  Alias '${name}' already exists in ${file}`);
    return;
  }

  if (foreignIdx !== -1 && !options.force) {
    throw new Error(
      `  A different '${name}' is already defined in ${file}:\n` +
        `    ${lines[foreignIdx].trim()}\n` +
        `  Re-run with --force to add the Chargebee alias anyway.`,
    );
  }

  if (content !== null) await backupOnce(file, content);

  let nextContent: string;
  if (ownedIdx !== -1) {
    const next = [...lines];
    next[ownedIdx] = line;
    nextContent = next.join(eol);
  } else if (content) {
    const separator = content.endsWith(eol) ? "" : eol;
    nextContent = `${content}${separator}${line}${eol}`;
  } else {
    nextContent = `${line}${eol}`;
  }

  await atomicWrite(file, nextContent);
  jsonResult({ name, file, shell, changed: true });

  humanLog(`  ${paint("32", "✔")}  Added alias '${name}' to ${file}`);
  humanLog(`  Run: ${sourceHint(shell, file)}`);
}

export async function removeAlias(name: string = DEFAULT_ALIAS_NAME): Promise<void> {
  validateAliasName(name);
  const target = detectShellTarget();
  if (!target) {
    printUnsupportedShell(name);
    return;
  }

  const { file, shell } = target;
  const removedFrom: string[] = [];
  let anyFile = false;
  for (const candidate of shellFilesFor(shell)) {
    const content = await readIfExists(candidate);
    if (content === null) continue;
    anyFile = true;
    const lines = content.split(/\r\n|\n/);
    const kept = lines.filter((l) => !(isOwnedLine(l) && definesName(shell, l.trim(), name)));
    if (kept.length === lines.length) continue;
    await backupOnce(candidate, content);
    await atomicWrite(candidate, kept.join(detectEol(content)));
    removedFrom.push(candidate);
  }

  if (removedFrom.length === 0) {
    jsonResult({ name, file, shell, removed: false });
    humanLog(anyFile ? `  No alias '${name}' found in ${file}` : `  No alias '${name}' found — ${file} does not exist`);
    return;
  }

  jsonResult({ name, file: removedFrom[0], shell, removed: true });
  for (const from of removedFrom) humanLog(`  ${paint("32", "✔")}  Removed alias '${name}' from ${from}`);
}

export async function showAlias(): Promise<void> {
  const target = detectShellTarget();
  if (!target) {
    printUnsupportedShell(DEFAULT_ALIAS_NAME);
    return;
  }

  const { file } = target;
  const files: Array<{ path: string; content: string }> = [];
  for (const path of shellFilesFor(target.shell)) {
    const content = await readIfExists(path);
    if (content !== null) files.push({ path, content });
  }
  if (files.length === 0) {
    jsonResult({ file, aliases: [] });
    humanLog("  No shell profile found");
    return;
  }

  const bin = binaryPath();
  let found = false;
  const aliases: string[] = [];

  for (const { path, content } of files) {
    for (const line of content.split(/\r\n|\n/)) {
      const trimmed = line.trim();
      const isAliasLike =
        trimmed.startsWith("alias ") || trimmed.startsWith("function ") || /^Set-Alias\s/i.test(trimmed);
      if (isAliasLike && trimmed.includes(bin)) {
        humanLog(`  ${trimmed} (in ${path})`);
        found = true;
        aliases.push(trimmed);
      }
    }
  }

  jsonResult({ file, aliases });
  if (!found) {
    humanLog(`  No chargebee aliases found in ${file}`);
    humanLog("  Run: chargebee alias set");
  }
}
