import { dirname } from "node:path";

/**
 * Safe edits to files the user owns (shell rc files, PowerShell profiles):
 * read without mistaking an unreadable file for an empty one, back up once
 * before the first edit, and write atomically keeping the file's mode and line
 * endings. A symlinked file (dotfile managers link ~/.zshrc into a repo) is
 * edited through the link; copies of its content are never readable by others.
 * Shared by `alias` and `completion install`.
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

/**
 * Copy the pre-existing file to `<file>.chargebee-cli.bak`, once, before the
 * first edit. Owner-only: the file may hold secrets (exported tokens).
 */
export async function backupOnce(file: string, content: string): Promise<void> {
  const { open, rm } = await import("node:fs/promises");
  const backup = `${file}.chargebee-cli.bak`;
  let handle: import("node:fs/promises").FileHandle;
  try {
    handle = await open(backup, "wx", 0o600);
  } catch (err) {
    // An open error says nothing about whether a backup exists (EMFILE comes
    // before the existence check), so leave whatever is there.
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return;
    throw err;
  }
  // From here the file is this call's: drop it if the write fails partway, so
  // a partial copy is never kept as the backup on the next run.
  try {
    await handle.writeFile(content, "utf-8");
  } catch (err) {
    try {
      await handle.close();
    } catch {
      // The write error is the one to report.
    }
    await rm(backup, { force: true });
    throw err;
  }
  await handle.close();
}

/**
 * The file a write to `file` must replace: the file a symlink points to, so
 * the link survives; renaming over the link would swap it for a copy.
 */
async function writeTarget(file: string): Promise<string> {
  const { lstat, readlink, realpath } = await import("node:fs/promises");
  try {
    if (!(await lstat(file)).isSymbolicLink()) return file;
  } catch {
    return file; // Nothing there yet: create it.
  }
  try {
    return await realpath(file);
  } catch {
    throw new Error(
      `  ${file} is a link to ${await readlink(file)}, which does not exist.\n` +
        "  Fix or remove the link, then try again.",
    );
  }
}

/**
 * Write via a temp file + rename in the same directory, preserving the
 * original's mode. The temp copy is owner-only until it takes that mode; a new
 * file gets the default mode, as any file the user creates.
 */
export async function atomicWrite(file: string, content: string): Promise<void> {
  const { chmod, mkdir, rename, rm, stat, writeFile } = await import("node:fs/promises");
  const target = await writeTarget(file);
  await mkdir(dirname(target), { recursive: true });
  let mode: number | undefined;
  try {
    mode = (await stat(target)).mode & 0o777;
  } catch {
    // No pre-existing file to match the mode of.
  }
  const tmp = `${target}.chargebee-cli.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, content, { encoding: "utf-8", mode: mode === undefined ? 0o666 : 0o600, flag: "wx" });
  try {
    if (mode !== undefined) await chmod(tmp, mode);
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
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
