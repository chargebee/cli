import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

describe("completion install / refresh / remove (artifact)", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "cb-completion-setup-"));
    mkdirSync(join(root, "home"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  for (const shell of ["zsh", "bash", "fish", "powershell"]) {
    it(`${shell}: writes the script and its startup line, refreshes it, and removes both`, async () => {
      const home = join(root, "home");
      const opts = {
        configDir: join(root, "config"),
        // HOME wins over the OS home on every platform; the profile path is the one PowerShell's installer would pass.
        extraEnv: {
          HOME: home,
          CHARGEBEE_CLI_TELEMETRY: "0",
          CHARGEBEE_CLI_POWERSHELL_PROFILE: join(home, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1"),
        },
      };

      const installed = await spawnCli(["--json", "completion", "install", "--shell", shell], opts);
      expect(installed.exitCode).toBe(0);
      const result = JSON.parse(installed.stdout) as { script: string; profile: string | null; changed: boolean };
      expect(result.changed).toBe(true);
      expect(result.script.startsWith(home)).toBe(true);
      expect(readFileSync(result.script, "utf8")).toContain("# chargebee-cli completion script");
      if (shell === "fish") expect(result.profile).toBeNull();
      else expect(readFileSync(result.profile!, "utf8")).toContain("# chargebee-cli completion");

      writeFileSync(result.script, "# chargebee-cli completion script: old copy\n");
      const refreshed = await spawnCli(["--json", "completion", "refresh"], opts);
      expect(JSON.parse(refreshed.stdout).refreshed[0]).toEqual({ shell, file: result.script, changed: true });
      expect(readFileSync(result.script, "utf8")).toContain("complete");

      const removed = await spawnCli(["completion", "remove", "--shell", shell], opts);
      expect(removed.exitCode).toBe(0);
      expect(existsSync(result.script)).toBe(false);
      if (result.profile) expect(readFileSync(result.profile, "utf8")).not.toContain("# chargebee-cli completion");
    });
  }
});
