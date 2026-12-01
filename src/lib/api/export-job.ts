/**
 * Wait for a Chargebee export job and optionally download its file.
 *
 * Every generated `export <resource>` command and `export retrieve` accept
 * `--wait`, `--download-to <path>` (implies `--wait`) and `--force`. Without
 * those flags the generated action prints the API response exactly as before.
 *
 * Waiting is capped at 15 minutes; the export keeps running on Chargebee and
 * `export retrieve <id> --wait|--download-to` resumes it. Polling goes through
 * the SDK (`export.retrieve`). The file itself sits behind a pre-signed
 * `download_url`, which is not a Chargebee API call, so it is fetched directly
 * and streamed to disk.
 */
import { randomBytes } from "node:crypto";
import { closeSync, createWriteStream, lstatSync, openSync, renameSync, rmSync, statSync, type Stats } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Command } from "commander";

/** The one part of a Commander command used here: raising a usage error. */
export type UsageErrors = Pick<Command, "error">;

import { EXIT_CODES } from "../exit-codes.js";
import { diagnostic, exitCommand, finishOutput, isJsonMode, OutputError, printJson } from "../output.js";
import { recordTelemetryError } from "../telemetry/error.js";
import { handleSdkError, printResult } from "./print.js";
import { getClient, transportErrorCode } from "./sdk.js";

/** How long `--wait` / `--download-to` wait before handing back a resume command. */
export const EXPORT_WAIT_MS = 15 * 60_000;
/**
 * Poll backoff: the first check 10 s after the start, then each delay is 1.5x
 * the last, capped at 60 s. Chargebee asks for at least 10 s between retrieves.
 */
const POLL_INITIAL_MS = 10_000;
const POLL_FACTOR = 1.5;
const POLL_MAX_MS = 60_000;
/** Consecutive transient poll failures that end the wait. */
const MAX_TRANSIENT_FAILURES = 3;
/** Human progress line cadence while an export is still running. */
const PROGRESS_INTERVAL_MS = 60_000;
/** Refresh a download link that expires within this window. */
const LINK_EXPIRY_MARGIN_MS = 30_000;
/** Abort a download that receives no bytes for this long. */
const DOWNLOAD_STALL_MS = 60_000;
/** `Export.mime_type` defaults to `zip`; 16 of the 18 export operations document a zip of CSV files. */
const DEFAULT_EXTENSION = "zip";
/** Operations whose file type is only known once the export finishes. */
const UNKNOWN_FORMAT_OPERATIONS = new Set(["retrieve", "deferred-revenue", "revenue-recognition"]);

/** Options the generated export commands pass through from Commander. */
export interface ExportCommandOptions {
  wait?: boolean;
  downloadTo?: string;
  force?: boolean;
  codeSample?: string;
}

/** Where `--download-to` puts the file, validated before the export starts. */
export interface DownloadTarget {
  /** The path as typed, for messages and the resume hint. */
  arg: string;
  /** Absolute directory the file is written into. */
  dir: string;
  /** File mode: the file name as given, possibly without an extension. Absent in directory mode. */
  name?: string;
}

/** A validated wait/download request. `null` from {@link prepareExportJob} means "print as today". */
export interface ExportJob {
  /** CLI operation that produced the job (`customers`, …, or `retrieve`). */
  operation: string;
  force: boolean;
  target?: DownloadTarget;
}

interface ExportDownload {
  download_url?: string;
  valid_till?: number;
}

interface ExportRecord {
  id: string;
  status?: string;
  mime_type?: unknown;
  operation_type?: unknown;
  download?: ExportDownload;
  [key: string]: unknown;
}

interface ExportClient {
  export: { retrieve(id: string): Promise<{ export: ExportRecord }> };
}

interface ExportRuntime {
  now(): number;
  /** Resolve after `ms`, or as soon as `signal` aborts, so a pending timer never keeps the process alive. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  /** Register a Ctrl+C / termination handler; returns its remover. */
  onInterrupt(handler: () => void): () => void;
  stallMs: number;
  /** Decides which trailing separators mark a directory. */
  platform: NodeJS.Platform;
  /** Random part of the temporary file name. */
  tempSuffix(): string;
}

function defaultOnInterrupt(handler: () => void): () => void {
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
  // SIGHUP doesn't exist on Windows.
  if (process.platform !== "win32") signals.push("SIGHUP");
  let seen = false;
  const listener = () => {
    // A second Ctrl+C while cleanup runs exits straight away.
    if (seen) process.exit(130);
    seen = true;
    handler();
  };
  for (const s of signals) process.on(s, listener);
  return () => {
    for (const s of signals) process.removeListener(s, listener);
  };
}

const defaultRuntime: ExportRuntime = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((done) => {
      const timer = setTimeout(done, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          done();
        },
        { once: true },
      );
    }),
  fetch: (url, init) => fetch(url, init),
  onInterrupt: defaultOnInterrupt,
  stallMs: DOWNLOAD_STALL_MS,
  platform: process.platform,
  tempSuffix: () => randomBytes(6).toString("hex"),
};

let runtime: ExportRuntime = defaultRuntime;

/** Test seam: replace clocks, sleeping, `fetch`, signal wiring and the platform. */
export function __setExportRuntimeForTest(partial: Partial<ExportRuntime>): void {
  runtime = { ...defaultRuntime, ...partial };
}

export function __resetExportRuntimeForTest(): void {
  runtime = defaultRuntime;
}

/** Raised when the user interrupts the wait or the download. */
class ExportInterrupted extends Error {
  constructor() {
    super("Export wait interrupted");
  }
}

/** Raised when the 15-minute wait elapses while the job is still running. */
class ExportTimeout extends Error {
  constructor(public readonly record: ExportRecord) {
    super("Export wait timed out");
  }
}

/** Raised when the finished file's type doesn't match the extension the user gave. */
class ExtensionMismatch extends Error {
  constructor(message: string, public readonly corrected: string) {
    super(message);
  }
}

/**
 * Delay before the next status check: 10 s first, then 1.5x the previous
 * delay, never more than 60 s and never less than 10 s.
 */
export function nextPollDelay(previousMs?: number): number {
  if (previousMs === undefined) return POLL_INITIAL_MS;
  return Math.min(POLL_MAX_MS, Math.max(POLL_INITIAL_MS, previousMs * POLL_FACTOR));
}

/** `1m 42s`, `15m`, `45s`, `1h 5m`. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s || parts.length === 0) parts.push(`${s}s`);
  return parts.slice(0, 2).join(" ");
}

export function formatBytes(bytes: number): string {
  const units = ["KB", "MB", "GB"];
  if (bytes < 1024) return `${bytes} B`;
  let value = bytes;
  let unit = "B";
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value.toFixed(1)} ${unit}`;
}

/** Quote a path for the copy-paste resume hint when it isn't shell-safe. */
function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Lower-case extension without the dot, or `""`. */
function fileExtension(name: string): string {
  return extname(name).slice(1).toLowerCase();
}

/** `name.csv` → `name.zip`; `name` → `name.zip`. */
function withExtension(arg: string, ext: string): string {
  const current = extname(arg);
  return `${current ? arg.slice(0, -current.length) : arg}.${ext}`;
}

/** `stat`, with "missing" as `undefined` and every other failure a usage error. */
function statOrMissing(path: string, display: string, command: UsageErrors): Stats | undefined {
  try {
    return statSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ENOTDIR") command.error(`error: ${display} is not a directory`);
    command.error(`error: cannot access ${display}: ${code ?? (err as Error).message}`);
  }
}

/** True when anything, even a broken symlink, already sits at `path`. */
function entryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prove a file can be created in `dir` by creating and deleting one. Catches
 * read-only disks, missing permissions and names the OS rejects, before the
 * export starts.
 */
function probeWritable(dir: string, name: string, display: string, command: UsageErrors): void {
  const probe = join(dir, `.${name}.${process.pid}.${randomBytes(3).toString("hex")}.probe`);
  try {
    closeSync(openSync(probe, "wx", 0o600));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    command.error(`error: cannot create files in ${display}: ${code ?? (err as Error).message}`);
  }
  rmSync(probe, { force: true });
}

/**
 * Resolve `--download-to` against the file system: an existing directory
 * (directory mode) or a file path whose parent exists (file mode).
 */
function resolveTarget(arg: string, command: UsageErrors, operation: string, force: boolean): DownloadTarget {
  if (arg.trim() === "" || arg === "-") {
    command.error("error: --download-to needs a file or directory path (writing to stdout is not supported)");
  }
  // path.resolve() drops a trailing separator, so read it from the raw argument.
  const trailing = (runtime.platform === "win32" ? /[\\/]$/ : /\/$/).test(arg);
  const bare = trailing ? arg.replace(/[\\/]+$/, "") || arg : arg;
  const path = resolve(arg);
  const stats = statOrMissing(path, trailing ? bare : dirname(arg), command);

  if (stats?.isDirectory()) {
    probeWritable(path, "chargebee-export", arg, command);
    return { arg, dir: path };
  }
  if (trailing) command.error(stats ? `error: ${bare} is not a directory` : `error: directory ${arg} does not exist`);
  if (stats && !stats.isFile()) command.error(`error: ${arg} is not a regular file or directory`);

  const dir = dirname(path);
  const parent = statOrMissing(dir, dirname(arg), command);
  if (!parent) command.error(`error: directory ${dirname(arg)} does not exist`);
  if (!parent.isDirectory()) command.error(`error: ${dirname(arg)} is not a directory`);

  const name = basename(path);
  const ext = fileExtension(name);
  if (ext && ext !== DEFAULT_EXTENSION && !UNKNOWN_FORMAT_OPERATIONS.has(operation)) {
    command.error(
      `error: this export is a .${DEFAULT_EXTENSION} file; use ${withExtension(arg, DEFAULT_EXTENSION)} or ${arg.slice(0, -ext.length - 1)}`,
      { code: "extension_mismatch" },
    );
  }
  // Without an extension the file gets the export's own; assume zip until it finishes.
  const assumed = ext ? path : `${path}.${DEFAULT_EXTENSION}`;
  const display = ext ? arg : `${arg}.${DEFAULT_EXTENSION}`;
  if (entryExists(assumed)) {
    if (statOrMissing(assumed, display, command)?.isDirectory()) command.error(`error: ${display} is a directory`);
    if (!force) command.error(`error: ${display} already exists; pass --force to overwrite it`, { code: "file_exists" });
  }
  probeWritable(dir, basename(assumed), dirname(arg), command);
  return { arg, dir, name };
}

/**
 * Validate the wait/download flags before the export starts, so a refusal
 * never leaves an orphan job running. Returns `null` when the command should
 * print its response as it always has.
 */
export function prepareExportJob(opts: ExportCommandOptions, command: UsageErrors, operation: string): ExportJob | null {
  const waiting = opts.wait === true || opts.downloadTo !== undefined;
  if (!waiting) {
    if (opts.force) command.error("error: --force requires --download-to");
    return null;
  }
  if (opts.codeSample) {
    diagnostic("Note: --wait, --download-to and --force apply to API calls only; the code sample shows the export request.");
    return null;
  }
  const force = opts.force === true;
  if (opts.downloadTo === undefined) {
    if (force) command.error("error: --force requires --download-to");
    return { operation, force };
  }
  return { operation, force, target: resolveTarget(opts.downloadTo, command, operation, force) };
}

/** The finished file's extension, from `mime_type` (`zip` when absent or odd). */
function extensionFor(record: ExportRecord): string {
  const raw = typeof record.mime_type === "string" ? record.mime_type.toLowerCase() : "";
  return /^[a-z0-9]{1,10}$/.test(raw) ? raw : DEFAULT_EXTENSION;
}

/**
 * A value made safe for a file name, or `undefined` when nothing is left.
 * `operation_type` arrives as `Customers` or `Item Prices`, so the result is
 * lower-cased to match the CLI command (`customers`, `item-prices`).
 */
function fileNamePart(value: unknown, lower = false): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = (lower ? value.toLowerCase() : value).replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || undefined;
}

interface Destination {
  /** Absolute path of the final file. */
  path: string;
  /** The path as the user would write it, for messages. */
  display: string;
}

/** Work out the final file once the export's type is known. */
function destinationFor(record: ExportRecord, job: ExportJob, target: DownloadTarget): Destination {
  const ext = extensionFor(record);
  if (target.name === undefined) {
    const operation = fileNamePart(record.operation_type, true) ?? (job.operation === "retrieve" ? "export" : job.operation);
    const file = `${operation}-${fileNamePart(record.id) ?? "export"}.${ext}`;
    return { path: join(target.dir, file), display: join(target.arg, file) };
  }
  const given = fileExtension(target.name);
  if (!given) return { path: join(target.dir, `${target.name}.${ext}`), display: `${target.arg}.${ext}` };
  if (given !== ext) {
    throw new ExtensionMismatch(
      `Export ${record.id} is a .${ext} file, but ${target.arg} ends in .${given}.`,
      withExtension(target.arg, ext),
    );
  }
  return { path: join(target.dir, target.name), display: target.arg };
}

/** Human progress: stderr, and never in `--json` mode. */
function progress(message: string): void {
  if (!isJsonMode()) process.stderr.write(`${message}\n`);
}

function resumeHint(id: string, job: ExportJob, downloadArg = job.target?.arg): string {
  return downloadArg !== undefined
    ? `chargebee export retrieve ${id} --download-to ${shellArg(downloadArg)}`
    : `chargebee export retrieve ${id} --wait`;
}

/** Reject when `signal` aborts; otherwise settle with `promise`. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new ExportInterrupted());
  return new Promise<T>((resolvePromise, reject) => {
    const onAbort = () => reject(new ExportInterrupted());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

type PollRetry = { kind: "rate-limit"; ms: number } | { kind: "transient" };

/**
 * How to carry on after a failed status check, or `undefined` when the error
 * is not worth retrying (bad id, auth, validation).
 */
function classifyPollError(err: unknown): PollRetry | undefined {
  if (err && typeof err === "object" && "http_status_code" in err) {
    const sdk = err as { http_status_code?: number; type?: string; headers?: Record<string, string> };
    if (sdk.http_status_code === 429) {
      const seconds = Number(sdk.headers?.["retry-after"]);
      return { kind: "rate-limit", ms: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0 };
    }
    if (sdk.type === "timeout" || (sdk.http_status_code ?? 0) >= 500) return { kind: "transient" };
    return undefined;
  }
  return transportErrorCode(err) ? { kind: "transient" } : undefined;
}

async function retrieve(client: ExportClient, id: string, signal: AbortSignal): Promise<ExportRecord> {
  const res = await raceAbort(client.export.retrieve(id), signal);
  return res.export;
}

/**
 * Poll until the job leaves `in_process`. Delays follow {@link nextPollDelay};
 * the last one is shortened so a final check lands on the 15-minute deadline.
 * A 429 waits for `Retry-After` (at least the current delay) without advancing
 * the backoff; transient failures advance it, and three in a row end the wait.
 */
async function waitForExport(client: ExportClient, initial: ExportRecord, signal: AbortSignal): Promise<ExportRecord> {
  const start = runtime.now();
  const deadline = start + EXPORT_WAIT_MS;
  let record = initial;
  let delay = nextPollDelay();
  let sleepMs = delay;
  let failures = 0;
  let lastProgress = start;

  while (record.status === "in_process") {
    const remaining = deadline - runtime.now();
    if (remaining <= 0) throw new ExportTimeout(record);
    await raceAbort(runtime.sleep(Math.min(sleepMs, remaining), signal), signal);
    try {
      record = await retrieve(client, record.id, signal);
      failures = 0;
      delay = nextPollDelay(delay);
      sleepMs = delay;
    } catch (err) {
      if (err instanceof ExportInterrupted) throw err;
      const retry = classifyPollError(err);
      if (!retry) throw err;
      if (retry.kind === "rate-limit") {
        sleepMs = Math.max(retry.ms, delay);
      } else {
        if (++failures >= MAX_TRANSIENT_FAILURES) throw err;
        delay = nextPollDelay(delay);
        sleepMs = delay;
      }
    }
    const now = runtime.now();
    if (record.status === "in_process" && now - lastProgress >= PROGRESS_INTERVAL_MS) {
      progress(`Export ${record.id} is still running (${formatDuration(now - start)} elapsed)...`);
      lastProgress = now;
    }
  }
  return record;
}

function linkExpiresSoon(record: ExportRecord): boolean {
  const validTill = record.download?.valid_till;
  return typeof validTill === "number" && validTill * 1000 - runtime.now() < LINK_EXPIRY_MARGIN_MS;
}

/** Check the destination again right before writing: the wait can take 15 minutes. */
function recheckDestination(dest: Destination, force: boolean): void {
  const dir = dirname(dest.path);
  let dirOk = false;
  try {
    dirOk = statSync(dir).isDirectory();
  } catch {
    // Reported below.
  }
  if (!dirOk) {
    throw new OutputError("export_download_failed", `Directory ${dirname(dest.display)} no longer exists.`);
  }
  if (!force && entryExists(dest.path)) {
    throw new OutputError("file_exists", `${dest.display} already exists; pass --force to overwrite it.`);
  }
}

/** True for errors from the Chargebee SDK, which keep their own exit codes. */
function isSdkError(err: unknown): boolean {
  return !!err && typeof err === "object" && "http_status_code" in err;
}

/**
 * Stream the export file to a temporary file beside the destination, then
 * rename it into place, so a failed download never leaves a partial file.
 */
async function downloadExport(
  client: ExportClient,
  completed: ExportRecord,
  dest: Destination,
  force: boolean,
  signal: AbortSignal,
): Promise<{ record: ExportRecord; bytes: number }> {
  recheckDestination(dest, force);
  let record = linkExpiresSoon(completed) ? await retrieve(client, completed.id, signal) : completed;

  for (let attempt = 0; ; attempt++) {
    const url = record.download?.download_url;
    if (!url) {
      throw new OutputError("export_download_failed", `Export ${record.id} completed without a download link.`);
    }

    const local = new AbortController();
    const onAbort = () => local.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        local.abort();
      }, runtime.stallMs);
    };
    // An unpredictable name, so nobody can pre-create the temporary file.
    const tmp = join(dirname(dest.path), `.${basename(dest.path)}.${runtime.tempSuffix()}.partial`);
    let created = false;

    try {
      armStall();
      const res = await runtime.fetch(url, { redirect: "follow", signal: local.signal });
      if (res.status === 403 && attempt === 0) {
        // The pre-signed link expired between polling and download: get a fresh one.
        await res.body?.cancel();
        record = await retrieve(client, record.id, signal);
        continue;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        throw new OutputError("export_download_failed", `Download of export ${record.id} failed: HTTP ${res.status}.`);
      }

      // O_CREAT|O_EXCL fails if anything, even a symlink, already sits at the
      // path: another local user can't hand us a readable file or redirect the
      // write. The earlier path checks can't guarantee that on their own.
      const fd = openSync(tmp, "wx", 0o600);
      created = true;
      let bytes = 0;
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          bytes += chunk.length;
          armStall();
          callback(null, chunk);
        },
      });
      await pipeline(
        Readable.fromWeb(res.body as unknown as Parameters<typeof Readable.fromWeb>[0]),
        counter,
        createWriteStream(tmp, { fd }),
        { signal: local.signal },
      );
      if (!force && entryExists(dest.path)) {
        throw new OutputError("file_exists", `${dest.display} appeared while the export was downloading; pass --force to overwrite it.`);
      }
      renameSync(tmp, dest.path);
      return { record, bytes };
    } catch (err) {
      // Only remove what this run created.
      if (created) rmSync(tmp, { force: true });
      if (signal.aborted) throw new ExportInterrupted();
      if (stalled) {
        throw new OutputError(
          "export_download_failed",
          `Download of export ${record.id} stalled: no data for ${formatDuration(runtime.stallMs)}.`,
        );
      }
      if (err instanceof OutputError || isSdkError(err)) throw err;
      // Disk full, permission lost, connection reset... Report the code only:
      // a network error's message can carry the pre-signed URL.
      const code = (err as NodeJS.ErrnoException | undefined)?.code ?? "connection error";
      throw new OutputError("export_download_failed", `Download of export ${record.id} to ${dest.display} failed: ${code}.`);
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/** Exit with a structured error after printing the reason (and, for failures, the export). */
function fail(exitCode: number, code: string, message: string, details: unknown, failedRecord?: ExportRecord): never {
  recordTelemetryError(code);
  if (failedRecord && !isJsonMode()) printResult({ export: failedRecord });
  diagnostic(message);
  finishOutput(exitCode, code, details);
  exitCommand(exitCode, code);
}

type JobOutcome =
  | { kind: "printed" }
  | { kind: "failed"; record: ExportRecord }
  | { kind: "error"; error: unknown; record: ExportRecord };

/** Wait, then download when asked. Prints the success result; reports failures to the caller. */
async function runJob(client: ExportClient, initial: ExportRecord, job: ExportJob, signal: AbortSignal): Promise<JobOutcome> {
  const id = initial.id;
  let record = initial;
  try {
    if (initial.status === "in_process") {
      const lead = job.operation === "retrieve" ? `Waiting for export ${id}` : `Export ${id} started. Waiting`;
      progress(`${lead} up to ${formatDuration(EXPORT_WAIT_MS)} for it to finish (Ctrl+C to stop).`);
    }
    const started = runtime.now();
    record = await waitForExport(client, initial, signal);
    if (record.status === "failed") return { kind: "failed", record };
    if (initial.status === "in_process") {
      progress(`Export ${id} completed in ${formatDuration(runtime.now() - started)}.`);
    }
    if (!job.target) {
      printResult({ export: record });
      return { kind: "printed" };
    }

    const dest = destinationFor(record, job, job.target);
    progress(`Downloading to ${dest.display}...`);
    const downloaded = await downloadExport(client, record, dest, job.force, signal);
    progress(`Saved ${dest.display} (${formatBytes(downloaded.bytes)}).`);
    printJson({ export: downloaded.record, file: { path: dest.path, bytes: downloaded.bytes } });
    return { kind: "printed" };
  } catch (error) {
    return { kind: "error", error, record };
  }
}

/**
 * Finish a generated export command: print the response as today, or wait for
 * the job (and download its file) when {@link prepareExportJob} returned a job.
 */
export async function finishExport(result: unknown, job: ExportJob | null): Promise<void> {
  const initial = (result as { export?: ExportRecord } | null | undefined)?.export;
  if (!job || !initial?.id) {
    printResult(result);
    return;
  }

  const client = (await getClient()) as unknown as ExportClient;
  const controller = new AbortController();
  const removeInterrupt = runtime.onInterrupt(() => controller.abort());
  let outcome: JobOutcome;
  try {
    outcome = await runJob(client, initial, job, controller.signal);
  } finally {
    removeInterrupt();
  }
  if (outcome.kind === "printed") return;

  const id = initial.id;
  const hint = resumeHint(id, job);
  if (outcome.kind === "failed") {
    fail(EXIT_CODES.ERROR, "export_failed", `Export ${id} failed on Chargebee.`,
      { export_id: id, status: outcome.record.status }, outcome.record);
  }
  const { error, record } = outcome;
  const details = { export_id: id, status: record.status };
  if (error instanceof ExportInterrupted) {
    fail(130, "export_interrupted",
      `Stopped waiting for export ${id}; it keeps running on Chargebee. Resume with: ${hint}`, details);
  }
  if (error instanceof ExportTimeout) {
    fail(EXIT_CODES.ERROR, "export_timeout",
      `Export ${id} is still running after ${formatDuration(EXPORT_WAIT_MS)}; it keeps running on Chargebee. Resume with: ${hint}`,
      details);
  }
  if (error instanceof ExtensionMismatch) {
    fail(EXIT_CODES.ERROR, "extension_mismatch",
      `${error.message} Retry with: ${resumeHint(id, job, error.corrected)}`, details);
  }
  if (error instanceof OutputError) {
    // Re-running without --force would hit the same existing file.
    const retry = error.code === "file_exists" ? `${hint} --force` : hint;
    fail(EXIT_CODES.ERROR, error.code, `${error.message} Retry with: ${retry}`, details);
  }
  diagnostic(`Export ${id} was not finished. Resume with: ${hint}`);
  handleSdkError(error);
}
