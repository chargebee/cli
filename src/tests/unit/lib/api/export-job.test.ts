import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __resetExportRuntimeForTest,
  __setExportRuntimeForTest,
  EXPORT_WAIT_MS,
  finishExport,
  formatBytes,
  formatDuration,
  nextPollDelay,
  prepareExportJob,
  type DownloadTarget,
  type ExportJob,
  type UsageErrors,
} from "../../../../lib/api/export-job.js";
import { __resetRuntimeState, __setClientFactory } from "../../../../lib/api/sdk.js";
import { finishOutput, OutputExit, withJsonOutput } from "../../../../lib/output.js";
import { takeTelemetryError } from "../../../../lib/telemetry/error.js";
import { createEnvPatcher } from "../../../../lib/test-support/_helpers.js";

type Step = Record<string, unknown> | { throw: unknown };

class ExitCalled extends Error {
  constructor(public readonly code: number) {
    super(`exit ${code}`);
  }
}

const env = createEnvPatcher();
let dir: string;
const START = 1_800_000_000_000;
let clock: number;
let sleeps: number[];
let retrieveCalls: string[];
let steps: Step[];
let interrupt: (() => void) | undefined;
let interruptRemoved: boolean;
/** When set, a `process.exit` call is only recorded (for exits from signal listeners). */
let recordExitOnly = false;
let exitCodes: number[];

function running(id = "ex_1"): Record<string, unknown> {
  return { id, operation_type: "customers", status: "in_process" };
}

function completed(id = "ex_1", url = "https://files.example.com/ex_1.zip", validTill?: number): Record<string, unknown> {
  return {
    id,
    operation_type: "customers",
    status: "completed",
    mime_type: "zip",
    download: { download_url: url, valid_till: validTill ?? START / 1000 + 3600 },
  };
}

function sdkError(status: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { http_status_code: status, message: `HTTP ${status}`, type: "invalid_request", api_error_code: "x", ...extra };
}

function networkError(): Error {
  return Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
}

function waitJob(overrides: Partial<ExportJob> = {}): ExportJob {
  return { operation: "customers", force: false, ...overrides };
}

/** A file-mode target as `prepareExportJob` builds it for `--download-to <name>` run inside `dir`. */
function fileTarget(name = "out.zip"): DownloadTarget {
  return { arg: name, dir, name };
}

function downloadJob(name = "out.zip", overrides: Partial<ExportJob> = {}): ExportJob {
  return waitJob({ target: fileTarget(name), ...overrides });
}

/** Files left in the temp directory, ignoring the config directory. */
function leftovers(): string[] {
  return readdirSync(dir).filter((f) => f !== "config");
}

/** Permission tests need POSIX modes and a non-root user. */
const canTestPermissions = process.platform !== "win32" && process.getuid?.() !== 0;

function useRuntime(overrides: Parameters<typeof __setExportRuntimeForTest>[0] = {}): void {
  __setExportRuntimeForTest({
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    onInterrupt: (handler) => {
      interrupt = handler;
      return () => {
        interruptRemoved = true;
      };
    },
    fetch: async () => new Response(new Uint8Array([1, 2, 3])),
    ...overrides,
  });
}

interface RunOutput {
  stdout: string;
  stderr: string;
  exit?: number;
}

async function run(result: unknown, job: ExportJob | null, opts: { json?: boolean } = {}): Promise<RunOutput> {
  const out: RunOutput = { stdout: "", stderr: "" };
  const log = spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out.stdout += `${a.join(" ")}\n`;
  });
  const err = spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    out.stderr += `${a.join(" ")}\n`;
  });
  const write = spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    out.stderr += String(chunk);
    return true;
  }) as never);
  const exit = spyOn(process, "exit").mockImplementation(((code?: number) => {
    exitCodes.push(code ?? 0);
    if (recordExitOnly) return;
    throw new ExitCalled(code ?? 0);
  }) as never);
  try {
    if (opts.json) {
      await withJsonOutput(async () => {
        try {
          await finishExport(result, job);
          finishOutput();
        } catch (e) {
          if (e instanceof OutputExit) out.exit = e.exitCode;
          else throw e;
        }
      });
    } else {
      await finishExport(result, job);
    }
  } catch (e) {
    if (e instanceof ExitCalled) out.exit = e.code;
    else throw e;
  } finally {
    log.mockRestore();
    err.mockRestore();
    write.mockRestore();
    exit.mockRestore();
  }
  return out;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cb-export-job-"));
  env.set("CHARGEBEE_CONFIG_DIR", join(dir, "config"));
  env.set("CHARGEBEE_SITE", "acme-test");
  env.set("CHARGEBEE_API_KEY", "test_key");
  env.set("CHARGEBEE_HOST", undefined);
  __resetRuntimeState();
  clock = START;
  sleeps = [];
  retrieveCalls = [];
  steps = [];
  interrupt = undefined;
  interruptRemoved = false;
  recordExitOnly = false;
  exitCodes = [];
  takeTelemetryError();
  __setClientFactory(() => ({
    export: {
      retrieve: async (id: string) => {
        retrieveCalls.push(id);
        const step = steps.shift();
        if (!step) throw new Error("test: no more retrieve steps");
        if ("throw" in step) throw step.throw;
        return { export: step, headers: { server: "ChargeBee" }, httpStatusCode: 200 };
      },
    },
  }) as never);
  useRuntime();
});

afterEach(() => {
  __setClientFactory(null);
  __resetRuntimeState();
  __resetExportRuntimeForTest();
  env.restore();
  rmSync(dir, { recursive: true, force: true });
});

describe("timing and formatting helpers", () => {
  it("backs off from 10s by 1.5x, capped at 60s and never under 10s", () => {
    expect(nextPollDelay()).toBe(10_000);
    expect(nextPollDelay(10_000)).toBe(15_000);
    expect(nextPollDelay(15_000)).toBe(22_500);
    expect(nextPollDelay(50_625)).toBe(60_000);
    expect(nextPollDelay(60_000)).toBe(60_000);
    expect(nextPollDelay(1_000)).toBe(10_000);
  });

  it.each([
    [0, "0s"],
    [45_000, "45s"],
    [102_000, "1m 42s"],
    [900_000, "15m"],
    [3_600_000, "1h"],
    [3_930_000, "1h 5m"],
  ])("formats %pms as %p", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });

  it.each([
    [0, "0 B"],
    [1023, "1023 B"],
    [2048, "2.0 KB"],
    [2.5 * 1024 * 1024, "2.5 MB"],
    [3 * 1024 ** 3, "3.0 GB"],
  ])("formats %p bytes as %p", (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});

/** What a Commander usage error carries, without Commander itself. */
class UsageError extends Error {
  constructor(message: string, public readonly code: string) {
    super(message);
  }
}

describe("prepareExportJob", () => {
  function command(): UsageErrors {
    return {
      error: (message: string, options?: { code?: string }) => {
        throw new UsageError(message, options?.code ?? "commander.error");
      },
    } as UsageErrors;
  }

  function refusal(fn: () => unknown): UsageError {
    try {
      fn();
    } catch (e) {
      if (e instanceof UsageError) return e;
      throw e;
    }
    throw new Error("expected a usage error");
  }

  function prepare(downloadTo: string, operation = "customers", force = false): ExportJob | null {
    return prepareExportJob({ downloadTo, force }, command(), operation);
  }

  function refused(downloadTo: string, operation = "customers"): UsageError {
    return refusal(() => prepare(downloadTo, operation));
  }

  it("returns null without the wait flags", () => {
    expect(prepareExportJob({}, command(), "customers")).toBeNull();
  });

  it("refuses --force without --download-to", () => {
    expect(refusal(() => prepareExportJob({ force: true }, command(), "customers")).message).toContain(
      "--force requires --download-to",
    );
    expect(refusal(() => prepareExportJob({ wait: true, force: true }, command(), "customers")).message).toContain(
      "--force requires --download-to",
    );
  });

  it("ignores the flags for a code sample, with a notice", () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(prepareExportJob({ wait: true, codeSample: "curl" }, command(), "customers")).toBeNull();
      expect(String(err.mock.calls[0]?.[0])).toContain("--wait, --download-to and --force apply to API calls only");
    } finally {
      err.mockRestore();
    }
  });

  it("builds a wait job", () => {
    expect(prepareExportJob({ wait: true }, command(), "customers")).toEqual({ operation: "customers", force: false });
  });

  it("treats a path in an existing directory as a file", () => {
    const arg = join(dir, "a.zip");
    expect(prepare(arg)).toEqual({ operation: "customers", force: false, target: { arg, dir, name: "a.zip" } });
    expect(prepare(join(dir, "A.ZIP"))?.target?.name).toBe("A.ZIP");
    expect(prepare(join(dir, "plain"))?.target?.name).toBe("plain");
  });

  it("treats an existing directory as directory mode, with or without a trailing slash", () => {
    mkdirSync(join(dir, "exports"));
    expect(prepare(join(dir, "exports"))?.target).toEqual({ arg: join(dir, "exports"), dir: join(dir, "exports") });
    expect(prepare(`${join(dir, "exports")}/`)?.target?.dir).toBe(join(dir, "exports"));
    expect(leftovers()).toEqual(["exports"]);
    expect(readdirSync(join(dir, "exports"))).toEqual([]);
  });

  it("refuses stdout and blank paths", () => {
    expect(refused("-").message).toContain("needs a file or directory path");
    expect(refused(" ").message).toContain("needs a file or directory path");
  });

  it("refuses a missing directory instead of creating it", () => {
    expect(refused(`${join(dir, "nope")}/`).message).toContain(`directory ${join(dir, "nope")}/ does not exist`);
    expect(refused(join(dir, "nope", "a.zip")).message).toContain(`directory ${join(dir, "nope")} does not exist`);
    expect(existsSync(join(dir, "nope"))).toBe(false);
  });

  it("reads a trailing backslash as a directory on Windows", () => {
    useRuntime({ platform: "win32" });
    expect(refused(`${join(dir, "nope")}\\`).message).toContain("does not exist");
  });

  it("refuses a path that runs through a file", () => {
    const file = join(dir, "report.zip");
    writeFileSync(file, "x");
    expect(refused(`${file}/`).message).toContain(`${file} is not a directory`);
    expect(refused(join(file, "out.zip")).message).toContain(`${file} is not a directory`);
  });

  it.skipIf(process.platform === "win32")("refuses devices and other special files", () => {
    expect(refused("/dev/null").message).toContain("/dev/null is not a regular file or directory");
  });

  it("refuses an extension that doesn't match a zip export, before it starts", () => {
    const err = refused(join(dir, "customers.csv"));
    expect(err.code).toBe("extension_mismatch");
    expect(err.message).toContain(`this export is a .zip file; use ${join(dir, "customers.zip")} or ${join(dir, "customers")}`);
  });

  it("leaves the extension check to completion when the format is not known yet", () => {
    expect(prepare(join(dir, "report.pdf"), "retrieve")?.target?.name).toBe("report.pdf");
    expect(prepare(join(dir, "report.pdf"), "deferred-revenue")?.target?.name).toBe("report.pdf");
  });

  it("refuses an existing file unless --force is given", () => {
    writeFileSync(join(dir, "exists.zip"), "old");
    const err = refused(join(dir, "exists.zip"));
    expect(err.code).toBe("file_exists");
    expect(err.message).toContain("pass --force to overwrite it");
    expect(prepare(join(dir, "exists.zip"), "customers", true)?.force).toBe(true);
  });

  it("checks the name with .zip added when no extension is given", () => {
    writeFileSync(join(dir, "customers.zip"), "old");
    expect(refused(join(dir, "customers")).message).toContain(`${join(dir, "customers.zip")} already exists`);
    rmSync(join(dir, "customers.zip"));
    mkdirSync(join(dir, "customers.zip"));
    expect(refusal(() => prepare(join(dir, "customers"), "customers", true)).message).toContain(
      `${join(dir, "customers.zip")} is a directory`,
    );
  });

  it.skipIf(process.platform === "win32")("counts a broken symlink as an existing file", () => {
    symlinkSync(join(dir, "missing"), join(dir, "link.zip"));
    expect(refused(join(dir, "link.zip")).code).toBe("file_exists");
  });

  it.skipIf(!canTestPermissions)("refuses a directory it cannot write to, before the export starts", () => {
    const locked = join(dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    try {
      expect(refused(join(locked, "a.zip")).message).toContain(`cannot create files in ${locked}: EACCES`);
      expect(refused(locked).message).toContain(`cannot create files in ${locked}: EACCES`);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  it.skipIf(!canTestPermissions)("reports a path it is not allowed to look into", () => {
    const sealed = join(dir, "sealed");
    mkdirSync(sealed);
    chmodSync(sealed, 0o000);
    try {
      expect(refused(join(sealed, "a.zip")).message).toContain("cannot access");
    } finally {
      chmodSync(sealed, 0o700);
    }
  });
});

describe("finishExport without a job", () => {
  it("prints the response exactly as before", async () => {
    const out = await run({ export: running(), headers: { a: "b" }, httpStatusCode: 200, isIdempotencyReplayed: false }, null);
    expect(out.stdout.trim()).toBe(JSON.stringify({ export: running() }, null, 2));
    expect(out.stderr).toBe("");
    expect(retrieveCalls).toEqual([]);
  });

  it("prints a response without an export id as is", async () => {
    const out = await run({ something: true }, waitJob());
    expect(JSON.parse(out.stdout)).toEqual({ something: true });
    expect(interrupt).toBeUndefined();
  });
});

describe("finishExport --wait", () => {
  it("returns at once when the export is already complete", async () => {
    const out = await run({ export: completed() }, waitJob());
    expect(JSON.parse(out.stdout)).toEqual({ export: completed() });
    expect(out.stderr).toBe("");
    expect(retrieveCalls).toEqual([]);
    expect(interruptRemoved).toBe(true);
  });

  it("first checks after 10s, backs off, and reports progress on stderr", async () => {
    steps = [running(), completed()];
    const out = await run({ export: running() }, waitJob());
    expect(out.exit).toBeUndefined();
    expect(JSON.parse(out.stdout)).toEqual({ export: completed() });
    expect(retrieveCalls).toEqual(["ex_1", "ex_1"]);
    expect(sleeps).toEqual([10_000, 15_000]);
    expect(out.stderr).toContain("Export ex_1 started. Waiting up to 15m for it to finish (Ctrl+C to stop).");
    expect(out.stderr).toContain("Export ex_1 completed in 25s.");
  });

  it("words the start line for export retrieve", async () => {
    steps = [completed()];
    const out = await run({ export: running() }, waitJob({ operation: "retrieve" }));
    expect(out.stderr).toContain("Waiting for export ex_1 up to 15m");
  });

  it("caps the delay at 60s and prints a still-running line at most once a minute", async () => {
    steps = [...Array.from({ length: 7 }, () => running()), completed()];
    const out = await run({ export: running() }, waitJob());
    expect(sleeps).toEqual([10_000, 15_000, 22_500, 33_750, 50_625, 60_000, 60_000, 60_000]);
    expect(out.stderr).toContain("Export ex_1 is still running (1m 21s elapsed)...");
    expect(out.stderr.match(/still running/g)).toHaveLength(3);
  });

  it("prints nothing on stderr in --json mode", async () => {
    steps = [completed()];
    const out = await run({ export: running() }, waitJob(), { json: true });
    expect(JSON.parse(out.stdout)).toEqual({ export: completed() });
    expect(out.stderr).toBe("");
  });

  it("exits 1 with the export on stdout when the export fails", async () => {
    const failed = { id: "ex_1", status: "failed" };
    steps = [failed];
    const out = await run({ export: running() }, waitJob());
    expect(out.exit).toBe(1);
    expect(JSON.parse(out.stdout)).toEqual({ export: failed });
    expect(out.stderr).toContain("Export ex_1 failed on Chargebee.");
    expect(takeTelemetryError()).toBe("export_failed");
  });

  it("emits one error envelope in --json mode when the export fails", async () => {
    steps = [{ id: "ex_1", status: "failed" }];
    const out = await run({ export: running() }, waitJob(), { json: true });
    expect(out.exit).toBe(1);
    expect(out.stdout).toBe("");
    expect(JSON.parse(out.stderr)).toEqual({
      error: {
        code: "export_failed",
        message: "Export ex_1 failed on Chargebee.",
        exit_code: 1,
        details: { export_id: "ex_1", status: "failed" },
      },
    });
  });

  it("stops after 15 minutes with a final check on the deadline and a resume hint", async () => {
    steps = Array.from({ length: 40 }, () => running());
    const out = await run({ export: running() }, waitJob());
    expect(out.exit).toBe(1);
    expect(sleeps).toHaveLength(18);
    expect(sleeps.at(-1)).toBe(48_125);
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(EXPORT_WAIT_MS);
    expect(retrieveCalls).toHaveLength(18);
    expect(out.stderr).toContain(
      "Export ex_1 is still running after 15m; it keeps running on Chargebee. Resume with: chargebee export retrieve ex_1 --wait",
    );
    expect(takeTelemetryError()).toBe("export_timeout");
  });

  it("reports a timeout as export_timeout in --json mode, quoting the path in the hint", async () => {
    steps = Array.from({ length: 40 }, () => running());
    const out = await run({ export: running() }, downloadJob("my file.zip"), { json: true });
    const { error } = JSON.parse(out.stderr);
    expect(error.code).toBe("export_timeout");
    expect(error.details).toEqual({ export_id: "ex_1", status: "in_process" });
    expect(error.message).toContain("chargebee export retrieve ex_1 --download-to 'my file.zip'");
  });

  it("waits for Retry-After on 429, at least the current delay, without counting failures", async () => {
    const limited = { throw: sdkError(429, { headers: { "retry-after": "30" } }) };
    steps = [limited, limited, limited, { throw: sdkError(429) }, completed()];
    const out = await run({ export: running() }, waitJob());
    expect(out.exit).toBeUndefined();
    expect(sleeps).toEqual([10_000, 30_000, 30_000, 30_000, 10_000]);
  });

  it("retries transient failures on the backoff schedule and resets after a success", async () => {
    steps = [
      { throw: networkError() },
      { throw: sdkError(503) },
      running(),
      { throw: sdkError(0, { type: "timeout" }) },
      { throw: networkError() },
      completed(),
    ];
    const out = await run({ export: running() }, waitJob());
    expect(out.exit).toBeUndefined();
    expect(JSON.parse(out.stdout)).toEqual({ export: completed() });
    expect(sleeps).toEqual([10_000, 15_000, 22_500, 33_750, 50_625, 60_000]);
  });

  it("gives up after three transient failures in a row, with a resume hint", async () => {
    steps = [running(), { throw: networkError() }, { throw: networkError() }, { throw: networkError() }];
    const out = await run({ export: running() }, waitJob());
    expect(out.exit).toBe(7);
    expect(retrieveCalls).toHaveLength(4);
    expect(out.stderr).toContain("Resume with: chargebee export retrieve ex_1 --wait");
  });

  it("does not retry a non-transient API error", async () => {
    steps = [{ throw: sdkError(404) }];
    const out = await run({ export: running() }, waitJob());
    expect(out.exit).toBe(5);
    expect(retrieveCalls).toHaveLength(1);
    expect(out.stderr).toContain("Resume with: chargebee export retrieve ex_1 --wait");
  });

  it("does not retry an unknown error", async () => {
    steps = [{ throw: new Error("boom") }];
    const out = await run({ export: running() }, waitJob());
    expect(out.exit).toBe(1);
    expect(out.stderr).toContain("boom");
  });

  it("stops on Ctrl+C with exit 130 and a resume hint", async () => {
    useRuntime({
      sleep: async (ms) => {
        sleeps.push(ms);
        interrupt?.();
      },
    });
    const out = await run({ export: running() }, waitJob());
    expect(out.exit).toBe(130);
    expect(retrieveCalls).toEqual([]);
    expect(interruptRemoved).toBe(true);
    expect(out.stderr).toContain("Stopped waiting for export ex_1; it keeps running on Chargebee.");
    expect(takeTelemetryError()).toBe("export_interrupted");
  });

  it("stops on Ctrl+C during a slow poll", async () => {
    __setClientFactory(() => ({
      export: {
        retrieve: () => {
          interrupt?.();
          return new Promise(() => {});
        },
      },
    }) as never);
    const out = await run({ export: running() }, waitJob(), { json: true });
    expect(out.exit).toBe(130);
    expect(JSON.parse(out.stderr).error.code).toBe("export_interrupted");
  });
});

describe("finishExport --download-to a file", () => {
  it("downloads the file, prints its path and size, and keeps it private", async () => {
    let fetched = "";
    useRuntime({
      fetch: async (url) => {
        fetched = url;
        return new Response(new Uint8Array([80, 75, 3, 4, 9]));
      },
    });
    steps = [completed()];
    const out = await run({ export: running() }, downloadJob());
    const path = join(dir, "out.zip");
    expect(out.exit).toBeUndefined();
    expect(fetched).toBe("https://files.example.com/ex_1.zip");
    expect([...readFileSync(path)]).toEqual([80, 75, 3, 4, 9]);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(out.stdout)).toEqual({ export: completed(), file: { path, bytes: 5 } });
    expect(out.stderr).toContain("Downloading to out.zip...");
    expect(out.stderr).toContain("Saved out.zip (5 B).");
    expect(out.stderr).not.toContain("files.example.com");
    expect(leftovers()).toEqual(["out.zip"]);
  });

  it("adds the export's extension when the name has none", async () => {
    const out = await run({ export: completed() }, downloadJob("customers"));
    expect(JSON.parse(out.stdout).file.path).toBe(join(dir, "customers.zip"));
    expect(out.stderr).toContain("Saved customers.zip (3 B).");
  });

  it("uses the export's mime_type, falling back to zip for an unexpected value", async () => {
    const pdf = { ...completed(), mime_type: "pdf" };
    const out = await run({ export: pdf }, downloadJob("report", { operation: "retrieve" }));
    expect(JSON.parse(out.stdout).file.path).toBe(join(dir, "report.pdf"));
    const odd = { ...completed(), mime_type: "application/zip" };
    const again = await run({ export: odd }, downloadJob("other"));
    expect(JSON.parse(again.stdout).file.path).toBe(join(dir, "other.zip"));
  });

  it("refuses a name whose extension doesn't match the finished file, before downloading", async () => {
    let fetched = false;
    useRuntime({
      fetch: async () => {
        fetched = true;
        return new Response(new Uint8Array([1]));
      },
    });
    const pdf = { ...completed(), mime_type: "pdf" };
    const out = await run({ export: pdf }, downloadJob("report.zip", { operation: "retrieve" }), { json: true });
    const { error } = JSON.parse(out.stderr);
    expect(error.code).toBe("extension_mismatch");
    expect(error.message).toBe(
      "Export ex_1 is a .pdf file, but report.zip ends in .zip. Retry with: chargebee export retrieve ex_1 --download-to report.pdf",
    );
    expect(fetched).toBe(false);
  });

  it("overwrites an existing file with --force", async () => {
    writeFileSync(join(dir, "out.zip"), "old");
    const out = await run({ export: completed() }, downloadJob("out.zip", { force: true }));
    expect(out.exit).toBeUndefined();
    expect([...readFileSync(join(dir, "out.zip"))]).toEqual([1, 2, 3]);
  });

  it("refuses a file that appeared while waiting, before downloading", async () => {
    steps = [completed()];
    useRuntime({
      sleep: async (ms) => {
        sleeps.push(ms);
        writeFileSync(join(dir, "out.zip"), "someone else");
      },
    });
    const out = await run({ export: running() }, downloadJob(), { json: true });
    expect(JSON.parse(out.stderr).error.code).toBe("file_exists");
    expect(readFileSync(join(dir, "out.zip"), "utf8")).toBe("someone else");
  });

  it.skipIf(process.platform === "win32")("streams into a new, private temporary file with an unpredictable name", async () => {
    const seen: string[] = [];
    let pulls = 0;
    useRuntime({
      fetch: async () =>
        new Response(
          new ReadableStream({
            // The first pull runs when the stream is built; look on the second, mid-download.
            pull(controller) {
              if (pulls++ === 0) {
                controller.enqueue(new Uint8Array([1]));
                return;
              }
              for (const f of readdirSync(dir).filter((n) => n.endsWith(".partial"))) {
                const stats = lstatSync(join(dir, f));
                seen.push(`${f} ${stats.isFile()} ${(stats.mode & 0o777).toString(8)}`);
              }
              controller.close();
            },
          }),
        ),
    });
    const out = await run({ export: completed() }, downloadJob());
    expect(out.exit).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/^\.out\.zip\.[0-9a-f]{12}\.partial true 600$/);
    expect(leftovers()).toEqual(["out.zip"]);
  });

  it.skipIf(process.platform === "win32")("never writes through a file or symlink planted at the temporary path", async () => {
    useRuntime({ tempSuffix: () => "planted" });
    writeFileSync(join(dir, "victim.txt"), "keep me");
    symlinkSync(join(dir, "victim.txt"), join(dir, ".out.zip.planted.partial"));
    const out = await run({ export: completed() }, downloadJob(), { json: true });
    const { error } = JSON.parse(out.stderr);
    expect(error.code).toBe("export_download_failed");
    expect(error.message).toContain("failed: EEXIST.");
    expect(readFileSync(join(dir, "victim.txt"), "utf8")).toBe("keep me");
    // Not created by this run, so not removed by it either.
    expect(lstatSync(join(dir, ".out.zip.planted.partial")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(dir, "out.zip"))).toBe(false);
  });

  it("refuses to replace a file that appeared during the download", async () => {
    useRuntime({
      fetch: async () => {
        writeFileSync(join(dir, "out.zip"), "someone else");
        return new Response(new Uint8Array([1]));
      },
    });
    const out = await run({ export: completed() }, downloadJob(), { json: true });
    expect(JSON.parse(out.stderr).error.code).toBe("file_exists");
    expect(readFileSync(join(dir, "out.zip"), "utf8")).toBe("someone else");
    expect(leftovers()).toEqual(["out.zip"]);
  });

  it("fails cleanly when the directory disappeared during the wait", async () => {
    mkdirSync(join(dir, "gone"));
    const job = waitJob({ target: { arg: "gone/out.zip", dir: join(dir, "gone"), name: "out.zip" } });
    rmSync(join(dir, "gone"), { recursive: true });
    const out = await run({ export: completed() }, job, { json: true });
    const { error } = JSON.parse(out.stderr);
    expect(error.code).toBe("export_download_failed");
    expect(error.message).toContain("Directory gone no longer exists.");
  });

  it("refreshes a link that is about to expire before downloading", async () => {
    const urls: string[] = [];
    useRuntime({
      fetch: async (url) => {
        urls.push(url);
        return new Response(new Uint8Array([1]));
      },
    });
    steps = [completed("ex_1", "https://files.example.com/fresh.zip")];
    const stale = completed("ex_1", "https://files.example.com/stale.zip", Math.floor(clock / 1000) + 10);
    const out = await run({ export: stale }, downloadJob());
    expect(out.exit).toBeUndefined();
    expect(urls).toEqual(["https://files.example.com/fresh.zip"]);
    expect(JSON.parse(out.stdout).export.download.download_url).toBe("https://files.example.com/fresh.zip");
  });

  it("refreshes the link once after a 403", async () => {
    const urls: string[] = [];
    useRuntime({
      fetch: async (url) => {
        urls.push(url);
        return urls.length === 1 ? new Response("expired", { status: 403 }) : new Response(new Uint8Array([7, 7]));
      },
    });
    steps = [completed("ex_1", "https://files.example.com/fresh.zip")];
    const out = await run({ export: completed() }, downloadJob());
    expect(out.exit).toBeUndefined();
    expect(urls).toEqual(["https://files.example.com/ex_1.zip", "https://files.example.com/fresh.zip"]);
  });

  it("fails after a second 403 with a retry hint", async () => {
    useRuntime({ fetch: async () => new Response("expired", { status: 403 }) });
    steps = [completed()];
    const out = await run({ export: completed() }, downloadJob());
    expect(out.exit).toBe(1);
    expect(out.stderr).toContain(
      "Download of export ex_1 failed: HTTP 403. Retry with: chargebee export retrieve ex_1 --download-to out.zip",
    );
    expect(takeTelemetryError()).toBe("export_download_failed");
  });

  it("keeps the SDK exit code when refreshing the link fails", async () => {
    useRuntime({ fetch: async () => new Response("expired", { status: 403 }) });
    steps = [{ throw: sdkError(404) }];
    const out = await run({ export: completed() }, downloadJob());
    expect(out.exit).toBe(5);
  });

  it("fails on a server error without leaving a file", async () => {
    useRuntime({ fetch: async () => new Response(null, { status: 500 }) });
    const out = await run({ export: completed() }, downloadJob(), { json: true });
    expect(JSON.parse(out.stderr).error.code).toBe("export_download_failed");
    expect(leftovers()).toEqual([]);
  });

  it("fails when the completed export has no download link", async () => {
    const out = await run({ export: { id: "ex_1", status: "completed" } }, downloadJob());
    expect(out.exit).toBe(1);
    expect(out.stderr).toContain("completed without a download link");
  });

  it("removes the partial file when the stream breaks, without echoing the error text", async () => {
    useRuntime({
      fetch: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2]));
              controller.error(new Error("reset https://files.example.com/secret"));
            },
          }),
        ),
    });
    const out = await run({ export: completed() }, downloadJob());
    expect(out.exit).toBe(1);
    expect(out.stderr).toContain("Download of export ex_1 to out.zip failed: connection error.");
    expect(out.stderr).not.toContain("secret");
    expect(leftovers()).toEqual([]);
  });

  it.skipIf(!canTestPermissions)("reports a write error by its code and cleans up", async () => {
    mkdirSync(join(dir, "ro"));
    const job = waitJob({ target: { arg: "ro/out.zip", dir: join(dir, "ro"), name: "out.zip" } });
    chmodSync(join(dir, "ro"), 0o500);
    try {
      const out = await run({ export: completed() }, job);
      expect(out.exit).toBe(1);
      expect(out.stderr).toContain("Download of export ex_1 to ro/out.zip failed: EACCES.");
    } finally {
      chmodSync(join(dir, "ro"), 0o700);
    }
    expect(readdirSync(join(dir, "ro"))).toEqual([]);
  });

  it("aborts a stalled download", async () => {
    useRuntime({ stallMs: 20, fetch: async (_url, init) => hangingResponse(init?.signal) });
    const out = await run({ export: completed() }, downloadJob());
    expect(out.exit).toBe(1);
    expect(out.stderr).toContain("Download of export ex_1 stalled: no data for 0s.");
    expect(leftovers()).toEqual([]);
  });

  it("stops on Ctrl+C during the download and removes the partial file", async () => {
    useRuntime({
      fetch: async (_url, init) => {
        setTimeout(() => interrupt?.(), 5);
        return hangingResponse(init?.signal);
      },
    });
    const out = await run({ export: completed() }, downloadJob());
    expect(out.exit).toBe(130);
    expect(out.stderr).toContain("Resume with: chargebee export retrieve ex_1 --download-to out.zip");
    expect(leftovers()).toEqual([]);
  });
});

describe("finishExport --download-to a directory", () => {
  function dirJob(overrides: Partial<ExportJob> = {}): ExportJob {
    mkdirSync(join(dir, "exports"), { recursive: true });
    return waitJob({ target: { arg: "exports", dir: join(dir, "exports") }, ...overrides });
  }

  it("names the file <operation>-<export id>.<ext>", async () => {
    const out = await run({ export: completed() }, dirJob());
    const path = join(dir, "exports", "customers-ex_1.zip");
    expect(JSON.parse(out.stdout).file).toEqual({ path, bytes: 3 });
    expect(out.stderr).toContain(`Saved ${join("exports", "customers-ex_1.zip")} (3 B).`);
    expect(existsSync(path)).toBe(true);
  });

  it("uses the operation_type when present, lower-cased and made safe for a file name", async () => {
    const record = { ...completed(), operation_type: "Item Prices/v2" };
    const out = await run({ export: record }, dirJob({ operation: "retrieve" }));
    expect(JSON.parse(out.stdout).file.path).toBe(join(dir, "exports", "item-prices-v2-ex_1.zip"));
  });

  it("falls back to the CLI operation, or export for retrieve", async () => {
    const { operation_type: _unused, ...bare } = completed();
    const started = await run({ export: bare }, dirJob());
    expect(JSON.parse(started.stdout).file.path).toBe(join(dir, "exports", "customers-ex_1.zip"));
    const odd = { ...bare, id: "!!" };
    const retrieved = await run({ export: odd }, dirJob({ operation: "retrieve" }));
    expect(JSON.parse(retrieved.stdout).file.path).toBe(join(dir, "exports", "export-export.zip"));
  });

  it("refuses an existing file before downloading, unless --force", async () => {
    let fetches = 0;
    useRuntime({
      fetch: async () => {
        fetches++;
        return new Response(new Uint8Array([4]));
      },
    });
    const job = dirJob();
    writeFileSync(join(dir, "exports", "customers-ex_1.zip"), "old");
    const out = await run({ export: completed() }, job, { json: true });
    const { error } = JSON.parse(out.stderr);
    expect(error.code).toBe("file_exists");
    expect(error.message).toContain("Retry with: chargebee export retrieve ex_1 --download-to exports --force");
    expect(fetches).toBe(0);
    const forced = await run({ export: completed() }, dirJob({ force: true }));
    expect(forced.exit).toBeUndefined();
    expect([...readFileSync(join(dir, "exports", "customers-ex_1.zip"))]).toEqual([4]);
  });
});

describe("default runtime", () => {
  it("sleeps, fetches a data URL and wires the process signals", async () => {
    __resetExportRuntimeForTest();
    // Real sleep and fetch. The first two clock reads start the wait; later ones
    // sit 5ms before the deadline, so the only real sleep is 5ms.
    let nowCalls = 0;
    __setExportRuntimeForTest({ now: () => (nowCalls++ < 2 ? START : START + EXPORT_WAIT_MS - 5) });
    const before = process.listenerCount("SIGINT");
    let during = 0;
    __setClientFactory(() => ({
      export: {
        retrieve: async () => {
          during = process.listenerCount("SIGINT");
          return { export: completed("ex_1", "data:application/zip;base64,UEsDBA==", 4_102_444_800) };
        },
      },
    }) as never);
    mkdirSync(join(dir, "dl"));
    const job = waitJob({ target: { arg: "dl/x.zip", dir: join(dir, "dl"), name: "x.zip" } });
    const out = await run({ export: running() }, job);
    expect(out.exit).toBeUndefined();
    expect(during).toBe(before + 1);
    expect(process.listenerCount("SIGINT")).toBe(before);
    expect([...readFileSync(join(dir, "dl", "x.zip"))]).toEqual([80, 75, 3, 4]);
  });

  it("cancels a pending sleep timer on Ctrl+C", async () => {
    __resetExportRuntimeForTest();
    __setExportRuntimeForTest({ now: () => clock });
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const cleared: unknown[] = [];
    const timers: unknown[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const t = realSetTimeout(fn, ms);
      timers.push(t);
      if ((ms ?? 0) >= 10_000) realSetTimeout(() => process.emit("SIGINT"), 5);
      return t;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((t: Parameters<typeof clearTimeout>[0]) => {
      cleared.push(t);
      realClearTimeout(t);
    }) as typeof clearTimeout;
    try {
      const started = Date.now();
      const out = await run({ export: running() }, waitJob(), { json: true });
      expect(out.exit).toBe(130);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(cleared).toContain(timers[0]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    }
  });

  it("aborts on the first signal and exits on the second", async () => {
    __resetExportRuntimeForTest();
    __setExportRuntimeForTest({
      now: () => clock,
      sleep: async () => {
        process.emit("SIGINT");
        recordExitOnly = true;
        try {
          process.emit("SIGINT");
        } finally {
          recordExitOnly = false;
        }
      },
    });
    const before = process.listenerCount("SIGINT");
    const out = await run({ export: running() }, waitJob());
    expect(exitCodes).toEqual([130, 130]);
    expect(out.exit).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});

/** A response whose body never yields data, and errors once `signal` aborts. */
function hangingResponse(signal: AbortSignal | null | undefined): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
      },
    }),
  );
}
