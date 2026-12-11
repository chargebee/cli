#!/usr/bin/env node
/**
 * npm `postinstall`: records the "npm" install-method marker for a global
 * install, has the CLI just installed refresh any Tab completion scripts the
 * user turned on and any global agent-skill copies an older CLI wrote (so
 * `npm install -g` updates keep them current, like `chargebee update`), and
 * prints onboarding hints. Best-effort only — a
 * failure here must never turn into a non-zero postinstall exit and break
 * `npm install`. No-ops for a local (non -g) install, when scripts are
 * explicitly ignored, or when there is no home directory to write under.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Runs the CLI just installed, quietly and best-effort. */
function runInstalledCli(args) {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
  spawnSync(process.execPath, [cli, ...args], {
    stdio: "ignore",
    timeout: 10_000,
    // Off so this neither records an event nor uses up the first-run notice.
    env: { ...process.env, CHARGEBEE_CLI_TELEMETRY: "0" },
  });
}

/** Rewrites only scripts that `chargebee completion install` wrote; never creates one. */
function refreshCompletion() {
  runInstalledCli(["completion", "refresh"]);
}

/** Rewrites only global skill copies an older CLI wrote and nobody edited; never installs one. */
function refreshSkills() {
  runInstalledCli(["skills", "refresh"]);
}

function main() {
  if (process.env.npm_config_ignore_scripts === "true") return;
  if (process.env.npm_config_global !== "true") return;
  if (!process.env.HOME && !process.env.USERPROFILE) return;

  const dir = process.env.CHARGEBEE_CONFIG_DIR || join(homedir(), ".chargebee", "cli");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "install-method"), "npm\n");
  try {
    refreshCompletion();
  } catch {
    // The scripts still work; they are refreshed on the next update.
  }
  try {
    refreshSkills();
  } catch {
    // An old skill copy still works; `chargebee skills update` refreshes it.
  }
  console.log(
    "\n  Using an AI agent? Install the Chargebee CLI skill:\n    chargebee skills add\n  Prefer a shorter command?\n    chargebee alias set\n  Tab completion for chargebee commands:\n    chargebee completion install\n",
  );
}

try {
  main();
} catch {
  // Marker/hint writing is a convenience; it must never fail the install.
}
