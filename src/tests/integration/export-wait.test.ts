/**
 * Isolated CLI tests: `--wait`, `--download-to` and `--force` on the
 * generated export commands, through the real Commander program with a fake
 * SDK client, a virtual clock and a fake `fetch`. No network.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildProgram } from "../../program.js";
import { __resetExportRuntimeForTest, __setExportRuntimeForTest } from "../../lib/api/export-job.js";
import { __setClientFactory } from "../../lib/api/sdk.js";
import { createEnvPatcher, runCli, setStdinIsTTY, setStdoutIsTTY } from "../../lib/test-support/_helpers.js";

const JOB_FLAGS = ["--wait", "--download-to", "--force"];

const env = createEnvPatcher();
let dir: string;
let clock: number;
let calls: string[];
let polls: Array<Record<string, unknown>>;
let fetched: string[];
let restoreTTY: Array<() => void>;

function exportRecord(status: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: "ex_1", operation_type: "customers", status, ...extra };
}

const COMPLETED = exportRecord("completed", {
  mime_type: "zip",
  download: { download_url: "https://files.example.com/ex_1.zip", valid_till: 4_102_444_800 },
});

function sdk<T extends Record<string, unknown>>(body: T) {
  return { ...body, headers: { server: "ChargeBee" }, httpStatusCode: 200, isIdempotencyReplayed: false };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cb-export-wait-"));
  env.set("CHARGEBEE_CONFIG_DIR", join(dir, "config"));
  env.set("CHARGEBEE_SITE", "acme-test");
  env.set("CHARGEBEE_API_KEY", "test_key");
  env.set("CHARGEBEE_ENV", undefined);
  env.set("CHARGEBEE_HOST", undefined);
  restoreTTY = [setStdinIsTTY(false), setStdoutIsTTY(false)];
  clock = 1_800_000_000_000;
  calls = [];
  polls = [];
  fetched = [];
  __setClientFactory(() => ({
    configuration: {
      list: async () => ({ configurations: [{ product_catalog_version: "v2", chargebee_response_schema_type: "items" }] }),
    },
    export: {
      customers: async (params: Record<string, unknown>) => {
        calls.push(`customers ${JSON.stringify(params)}`);
        return sdk({ export: exportRecord("in_process") });
      },
      retrieve: async (id: string) => {
        calls.push(`retrieve ${id}`);
        return sdk({ export: polls.shift() ?? exportRecord("in_process") });
      },
    },
  }) as never);
  __setExportRuntimeForTest({
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    onInterrupt: () => () => {},
    fetch: async (url) => {
      fetched.push(url);
      return new Response(new Uint8Array([80, 75, 5, 6]));
    },
  });
});

afterEach(() => {
  __setClientFactory(null);
  __resetExportRuntimeForTest();
  env.restore();
  for (const restore of restoreTTY.reverse()) restore();
  rmSync(dir, { recursive: true, force: true });
});

describe("export commands without the wait flags", () => {
  it("print the started export exactly as before", async () => {
    const result = await runCli(["export", "customers", "-d", "export_type=data"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(JSON.stringify({ export: exportRecord("in_process") }, null, 2));
    expect(result.stderr).toBe("");
    expect(calls).toEqual(['customers {"export_type":"data"}']);
  });
});

describe("export --wait", () => {
  it("starts the export, polls it and prints the finished export", async () => {
    polls = [exportRecord("in_process"), COMPLETED];
    const result = await runCli(["export", "customers", "-d", "export_type=data", "--wait"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ export: COMPLETED });
    expect(calls).toEqual(['customers {"export_type":"data"}', "retrieve ex_1", "retrieve ex_1"]);
    expect(result.stderr).toContain("Export ex_1 started.");
  });

  it("emits exactly one JSON value in --json mode", async () => {
    polls = [COMPLETED];
    const result = await runCli(["--json", "export", "customers", "--wait"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ export: COMPLETED });
    expect(result.stderr).toBe("");
  });

  it("stops after 15 minutes with export_timeout and a resume hint", async () => {
    const result = await runCli(["--json", "export", "customers", "--wait"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("");
    const { error } = JSON.parse(result.stderr);
    expect(error.code).toBe("export_timeout");
    expect(error.message).toContain("Resume with: chargebee export retrieve ex_1 --wait");
    expect(error.details).toEqual({ export_id: "ex_1", status: "in_process" });
  });

  it("reports a failed export with exit 1", async () => {
    polls = [exportRecord("failed")];
    const result = await runCli(["export", "customers", "--wait"]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stdout)).toEqual({ export: exportRecord("failed") });
    expect(result.stderr).toContain("Export ex_1 failed on Chargebee.");
  });

  it("waits on an existing export through export retrieve", async () => {
    polls = [exportRecord("in_process"), COMPLETED];
    const result = await runCli(["export", "retrieve", "ex_1", "--wait"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ export: COMPLETED });
    expect(result.stderr).toContain("Waiting for export ex_1");
  });

  it("does not prompt on a live site", async () => {
    env.set("CHARGEBEE_SITE", "acme");
    env.set("CHARGEBEE_API_KEY", "live_key");
    polls = [COMPLETED];
    const result = await runCli(["export", "customers", "--wait"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain("Refusing");
  });
});

describe("export --download-to", () => {
  it("downloads the finished export to the given path", async () => {
    polls = [COMPLETED];
    const file = join(dir, "customers.zip");
    const result = await runCli(["export", "customers", "-d", "export_type=data", "--download-to", file]);
    expect(result.exitCode).toBe(0);
    expect([...readFileSync(file)]).toEqual([80, 75, 5, 6]);
    expect(fetched).toEqual(["https://files.example.com/ex_1.zip"]);
    expect(JSON.parse(result.stdout)).toEqual({ export: COMPLETED, file: { path: file, bytes: 4 } });
    expect(result.stderr).toContain("Saved");
  });

  it("downloads an existing export through export retrieve", async () => {
    polls = [COMPLETED];
    const file = join(dir, "again.zip");
    const result = await runCli(["--json", "export", "retrieve", "ex_1", "--download-to", file]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).file).toEqual({ path: file, bytes: 4 });
    expect(calls).toEqual(["retrieve ex_1"]);
  });

  it("refuses an existing file before starting the export", async () => {
    const file = join(dir, "exists.zip");
    writeFileSync(file, "old");
    const result = await runCli(["--json", "export", "customers", "--download-to", file]);
    expect(result.exitCode).toBe(1);
    expect(JSON.parse(result.stderr).error.code).toBe("file_exists");
    expect(calls).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("old");
  });

  it("overwrites an existing file with --force", async () => {
    polls = [COMPLETED];
    const file = join(dir, "exists.zip");
    writeFileSync(file, "old");
    const result = await runCli(["export", "customers", "--download-to", file, "--force"]);
    expect(result.exitCode).toBe(0);
    expect([...readFileSync(file)]).toEqual([80, 75, 5, 6]);
  });

  it("adds .zip to a name without an extension", async () => {
    polls = [COMPLETED];
    const result = await runCli(["--json", "export", "customers", "--download-to", join(dir, "customers")]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).file.path).toBe(join(dir, "customers.zip"));
    expect(existsSync(join(dir, "customers.zip"))).toBe(true);
  });

  it("saves into an existing directory as <operation>-<export id>.zip", async () => {
    polls = [COMPLETED];
    mkdirSync(join(dir, "exports"));
    const result = await runCli(["--json", "export", "customers", "--download-to", join(dir, "exports")]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).file.path).toBe(join(dir, "exports", "customers-ex_1.zip"));
  });

  it("refuses a mismatched extension and a missing directory before starting the export", async () => {
    const csv = await runCli(["--json", "export", "customers", "--download-to", join(dir, "customers.csv")]);
    expect(csv.exitCode).toBe(1);
    expect(JSON.parse(csv.stderr).error.code).toBe("extension_mismatch");
    const missing = await runCli(["export", "customers", "--download-to", `${join(dir, "nope")}/`]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr).toContain("does not exist");
    expect(calls).toEqual([]);
    expect(existsSync(join(dir, "nope"))).toBe(false);
  });
});

describe("export flag usage", () => {
  it("rejects --force without --download-to before any API call", async () => {
    const force = await runCli(["export", "customers", "--force"]);
    expect(force.exitCode).toBe(1);
    expect(force.stderr).toContain("--force requires --download-to");
    expect(calls).toEqual([]);
  });

  it("has no --timeout, --output or -o option", async () => {
    for (const flag of [["--timeout", "5m"], ["--output", "x.zip"], ["-o", "x.zip"]]) {
      const result = await runCli(["export", "customers", "--wait", ...flag]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("unknown option");
    }
    expect(calls).toEqual([]);
  });

  it("ignores the wait flags for --code-sample, with a notice", async () => {
    const file = join(dir, "never.zip");
    const result = await runCli(["export", "customers", "--download-to", file, "--code-sample", "curl"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("apply to API calls only");
    expect(result.stdout).toContain("/api/v2/exports/customers");
    expect(calls).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it("documents the flags in export help", async () => {
    const result = await runCli(["export", "customers", "--help"]);
    for (const flag of JOB_FLAGS) expect(result.stdout).toContain(flag);
    expect(result.stdout).toContain("--download-to <path>");
    expect(result.stdout).not.toContain("--output");
    expect(result.stdout).toContain("WAIT AND DOWNLOAD");
  });

  it("adds the flags to every export operation and to nothing else", () => {
    const program = buildProgram("test");
    const exportCommand = program.commands.find((c) => c.name() === "export");
    expect(exportCommand?.commands.length).toBe(19);
    for (const resource of program.commands) {
      for (const operation of resource.commands) {
        const longs = operation.options.map((o) => o.long);
        const has = JOB_FLAGS.filter((flag) => longs.includes(flag));
        if (resource.name() === "export") expect(has).toEqual(JOB_FLAGS);
        else if (longs.includes("--data")) expect(has).toEqual([]);
      }
    }
  });
});
