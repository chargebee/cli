import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { spawnCli } from "../../lib/test-support/_spawn.js";

/** Every file under `dir`, relative. */
function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath.slice(dir.length), entry.name))
    .sort();
}

describe("completion requests (artifact)", () => {
  let dir: string;

  beforeEach(() => {
    // A fresh install: telemetry enabled, first-run notice not yet shown.
    dir = mkdtempSync(join(tmpdir(), "cb-complete-"));
    mkdirSync(join(dir, "profiles"));
    writeFileSync(join(dir, "profiles", "test-site.json"), "{}");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("answers on stdout and records nothing: no telemetry event, no notice, no state", async () => {
    const before = files(dir);
    const { stdout, stderr, exitCode } = await spawnCli(["complete", "--", "customer", "cr"], { configDir: dir });
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe("create\tCreate a customer\n:4");
    expect(files(dir)).toEqual(before);
  });

  it("completes profile names and -d keys", async () => {
    const profiles = await spawnCli(["complete", "--", "customer", "list", "--use-profile", ""], { configDir: dir });
    expect(profiles.stdout).toBe("test-site\tprofile\n:4");
    const keys = await spawnCli(["complete", "--", "customer", "create", "-d", "first_"], { configDir: dir });
    expect(keys.stdout).toBe("first_name=\tstring\n:6");
  });

  it("exits 0 with an empty answer for words it cannot place", async () => {
    const { stdout, stderr, exitCode } = await spawnCli(["complete", "--", "nope", "nope", ""], { configDir: dir });
    expect(exitCode).toBe(0);
    expect(stderr).toBe("");
    expect(stdout).toBe(":4");
  });
});
