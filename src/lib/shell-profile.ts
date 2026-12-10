import { existsSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Safe edits to files the user owns (shell rc files, PowerShell profiles):
 * read without mistaking an unreadable file for an empty one, back up once
 * before the first edit, and write atomically keeping the file's mode and line
 * endings. Shared by `alias` and `completion install`.
 */

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function powershellQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function detectEol(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/**
 * The file's content, or null when it does not exist. Any other read failure
 * (permissions, I/O) propagates so callers never mistake an unreadable file
 * for an empty one and overwrite it.
 */
export async function readIfExists(file: string): Promise<string | null> {
  const { readFile } = await import("node:fs/promises");
  try {
    return await readFile(file, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw new Error(`Cannot read ${file}: ${(err as Error).message}`);
  }
}

/** Copy the pre-existing file to `<file>.chargebee-cli.bak`, once, before the first edit. */
export async function backupOnce(file: string, content: string): Promise<void> {
  const backupPath = `${file}.chargebee-cli.bak`;
  if (existsSync(backupPath)) return;
  const { writeFile } = await import("node:fs/promises");
  await writeFile(backupPath, content, "utf-8");
}

/** Write via a temp file + rename in the same directory, preserving the original mode. */
export async function atomicWrite(file: string, content: string): Promise<void> {
  const { chmod, mkdir, rename, stat, writeFile } = await import("node:fs/promises");
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.chargebee-cli.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, content, "utf-8");
  try {
    const { mode } = await stat(file);
    await chmod(tmp, mode & 0o777);
  } catch {
    // No pre-existing file to match the mode of.
  }
  await rename(tmp, file);
}

export type OwnedLineChange = "unchanged" | "added" | "updated";

/**
 * Make `line` the file's one line for which `isOwned` holds: unchanged when it
 * is already there, replaced in place when an older owned line exists (later
 * duplicates are dropped), otherwise appended. Creates the file if needed.
 */
export async function upsertOwnedLine(
  file: string,
  isOwned: (line: string) => boolean,
  line: string,
): Promise<OwnedLineChange> {
  const content = await readIfExists(file);
  const eol = content !== null ? detectEol(content) : "\n";
  const lines = content !== null ? content.split(/\r\n|\n/) : [];
  const owned = lines.flatMap((l, i) => (isOwned(l) ? [i] : []));

  if (owned.length === 1 && lines[owned[0]] === line) return "unchanged";
  if (content !== null) await backupOnce(file, content);

  let next: string;
  if (owned.length > 0) {
    const keep = lines.flatMap((l, i) => (i === owned[0] ? [line] : owned.includes(i) ? [] : [l]));
    next = keep.join(eol);
  } else if (content) {
    next = `${content}${content.endsWith(eol) ? "" : eol}${line}${eol}`;
  } else {
    next = `${line}${eol}`;
  }
  await atomicWrite(file, next);
  return owned.length > 0 ? "updated" : "added";
}

/** Drop every owned line. null: the file does not exist; false: no owned line was there. */
export async function removeOwnedLines(file: string, isOwned: (line: string) => boolean): Promise<boolean | null> {
  const content = await readIfExists(file);
  if (content === null) return null;
  const lines = content.split(/\r\n|\n/);
  const kept = lines.filter((l) => !isOwned(l));
  if (kept.length === lines.length) return false;
  await backupOnce(file, content);
  await atomicWrite(file, kept.join(detectEol(content)));
  return true;
}
