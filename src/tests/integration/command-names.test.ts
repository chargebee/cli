import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildProgram } from "../../program.js";
import { createEnvPatcher, runCli } from "../../lib/test-support/_helpers.js";

/** Names agents use for operations, from docs pages and SDK methods, and the command each runs. */
const otherNames: Array<[string[], string[]]> = [
  [["invoice", "void-an-invoice"], ["invoice", "void-invoice"]],
  [["invoice", "voidInvoice"], ["invoice", "void-invoice"]],
  [["invoice", "void_an_invoice"], ["invoice", "void-invoice"]],
  [["subscription", "cancel-subscription-for-items"], ["subscription", "cancel-for-items"]],
  [["subscription", "updateForItems"], ["subscription", "update-for-items"]],
  [["subscription", "create-subscription-for-items"], ["subscription", "create-with-items"]],
  [["itemPrice", "list"], ["item-price", "list"]],
];

describe("other names for commands", () => {
  // No saved profile or environment site: no catalog is known, so nothing is
  // blocked and code samples come out the same on every machine.
  const env = createEnvPatcher();
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "cb-names-home-"));
    env.setHome(home);
    env.set("CHARGEBEE_CONFIG_DIR", join(home, "cfg"));
    env.set("CHARGEBEE_SITE", undefined);
    env.set("CHARGEBEE_API_KEY", undefined);
  });
  afterEach(() => {
    env.restore();
    rmSync(home, { recursive: true, force: true });
  });

  it("runs the same command as its registered name", async () => {
    for (const [other, canonical] of otherNames) {
      const a = await runCli([...canonical, "--code-sample", "curl"]);
      const b = await runCli([...other, "--code-sample", "curl"]);
      expect(a.exitCode).toBe(0);
      expect(b.exitCode).toBe(0);
      expect(b.stdout).toBe(a.stdout);
    }
  });

  it("keeps a Product Catalog 1.0 operation ID on the 1.0 command", async () => {
    const a = await runCli(["subscription", "update", "--code-sample", "curl", "--pc-version", "v1"]);
    const b = await runCli(["subscription", "update-a-subscription", "--code-sample", "curl", "--pc-version", "v1"]);
    expect(a.exitCode).toBe(0);
    expect(b.exitCode).toBe(0);
    expect(b.stdout).toBe(a.stdout);
    expect(b.stdout).toContain("/subscriptions/{subscription-id} ");
    expect(b.stdout).not.toContain("update_for_items");
  });

  it("still reports a word that is no command in any spelling", async () => {
    const { exitCode, stderr } = await runCli(["invoice", "voidinvoice"]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("unknown command 'voidinvoice'");
  });

  it("lists operation IDs in JSON help, and keeps text help to the name", async () => {
    const json = await runCli(["invoice", "void-invoice", "--help", "--json"]);
    expect(JSON.parse(json.stdout).aliases).toContain("void-an-invoice");
    const text = await runCli(["invoice", "voidInvoice", "--help"]);
    expect(text.stdout).toMatch(/^Usage: chargebee invoice void-invoice \[options\]/);
    const list = await runCli(["invoice", "--help"]);
    expect(list.stdout).toContain("void-invoice [options]");
    expect(list.stdout).not.toContain("void-an-invoice");
  });

  it("gives every alias to exactly one operation, and never another command's name", () => {
    const program = buildProgram("test");
    for (const resource of program.commands) {
      const seen = new Map<string, string>();
      for (const op of resource.commands) {
        for (const name of [op.name(), ...op.aliases()]) {
          expect(seen.get(name) ?? op.name()).toBe(op.name());
          seen.set(name, op.name());
        }
      }
    }
  });
});
