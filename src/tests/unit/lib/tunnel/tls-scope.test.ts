/**
 * Certificate checks may be turned off in exactly one place: the request to the
 * developer's local handler (`requestLocalHandler`, behind `--skip-verify`).
 * Every other connection the CLI makes (the Chargebee API, the webhook tunnel,
 * `update`, exports, docs, telemetry, feedback) must keep full checks, so no
 * other source file may contain a TLS-bypass setting.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "../../../../..");

/** The one file allowed to turn certificate checks off, for forwards only. */
const ALLOWED = "src/lib/tunnel/local-request.ts";

/** Settings that turn off or weaken certificate verification. */
const BYPASS = /rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|checkServerIdentity/;

function sourceFiles(): string[] {
  const glob = new Bun.Glob("src/**/*.ts");
  return [...glob.scanSync({ cwd: repoRoot })].filter((rel) => !rel.startsWith("src/tests/"));
}

describe("TLS bypass scope", () => {
  test("scans the CLI sources", () => {
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain(ALLOWED);
  });

  test(`only ${ALLOWED} may turn off certificate checks`, () => {
    const offenders = sourceFiles()
      .filter((rel) => rel !== ALLOWED)
      .filter((rel) => BYPASS.test(readFileSync(join(repoRoot, rel), "utf8")));
    expect(offenders).toEqual([]);
  });

  test("the local request turns them off in one place only, and only for skipVerify", () => {
    const text = readFileSync(join(repoRoot, ALLOWED), "utf8");
    const lines = text.split("\n").filter((line) => BYPASS.test(line));
    expect(lines).toEqual(["    if (secure) options.rejectUnauthorized = !init.skipVerify;"]);
  });
});
