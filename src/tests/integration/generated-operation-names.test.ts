import { describe, expect, it } from "bun:test";
import type { Command } from "commander";

import { buildProgram } from "../../program.js";
import { runCli } from "../../lib/test-support/_helpers.js";
import { docsOperationIds } from "../../commands/generated/docs-operations.js";
import { resolveApiOperation } from "../../lib/operation-names.js";

const previousNames: Record<string, Record<string, string>> = {
  alert: {
    "application-alerts-for-subscription": "application_alerts-for-subscription",
  },
  "alert-status": {
    "alert-statuses-for-alert": "alert_statuses-for-alert",
    "alert-statuses-for-subscription": "alert_statuses-for-subscription",
  },
  "payment-voucher": {
    "payment-vouchers-for-customer": "payment_vouchers-for-customer",
    "payment-vouchers-for-invoice": "payment_vouchers-for-invoice",
  },
  "omnichannel-subscription": {
    "omnichannel-transactions-for-omnichannel-subscription":
      "omnichannel_transactions-for-omnichannel-subscription",
  },
};

/** Built-in subcommands (e.g. `event replay`) attach to generated groups but have no --data and no operation ID. */
const isGenerated = (operation: Command) => operation.options.some((option) => option.long === "--data");

describe("generated API operation names", () => {
  it("maps every generated command to its OpenAPI operation IDs, and each alias to its command's", () => {
    const program = buildProgram("test");
    const resources = program.commands.filter((command) =>
      command.commands.some((operation) => operation.options.some((option) => option.long === "--data"))
    );
    for (const resource of resources) {
      const mapped = docsOperationIds[resource.name()];
      expect(mapped).toBeDefined();
      for (const operation of resource.commands.filter(isGenerated)) {
        expect(mapped[operation.name()]).toBeDefined();
        for (const alias of operation.aliases()) {
          // Aliases are declared once, on the command; the map holds registered names only.
          expect(mapped[alias]).toBeUndefined();
          expect(resolveApiOperation(program, resource.name(), alias)?.ids).toEqual(mapped[operation.name()]);
        }
      }
    }
  });

  it("uses kebab case for every operation and retains published mixed-name aliases", () => {
    const program = buildProgram("test");
    const resources = program.commands.filter((command) =>
      command.commands.some((operation) => operation.options.some((option) => option.long === "--data"))
    );
    const operations = resources.flatMap((resource) => resource.commands);

    expect(operations.length).toBeGreaterThan(0);
    for (const operation of operations) {
      expect(operation.name()).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    }

    for (const [resourceName, names] of Object.entries(previousNames)) {
      const resource = resources.find((command) => command.name() === resourceName);
      expect(resource).toBeDefined();
      for (const [canonical, previous] of Object.entries(names)) {
        const operation = resource!.commands.find((command) => command.name() === canonical);
        expect(operation?.aliases()).toContain(previous);
      }
    }
  });

  it("names every alias as a docs page is named, even when a spec operation ID has a stray underscore", () => {
    const program = buildProgram("test");
    for (const resource of program.commands) {
      for (const operation of resource.commands.filter(isGenerated)) {
        for (const alias of operation.aliases()) expect(alias).toMatch(/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/);
      }
    }
    // The spec's ID is `retrieve_an_attached_item_`; its docs page is `retrieve-an-attached-item`.
    expect(resolveApiOperation(program, "attached-item", "retrieve-an-attached-item")?.command).toBe("retrieve");
  });

  it("does not advertise code samples for generator-unsupported SDK resources", () => {
    expect(docsOperationIds["non-subscription"]?.["process-receipt"]).toEqual({
      v1: "",
      v2: "",
    });
  });

  it("runs each command through its canonical and previous name", async () => {
    for (const [resource, names] of Object.entries(previousNames)) {
      for (const [canonicalName, previousName] of Object.entries(names)) {
        const canonical = await runCli([resource, canonicalName, "-s", "list"]);
        const previous = await runCli([resource, previousName, "-s", "list"]);
        expect(canonical.exitCode).toBe(0);
        expect(previous.exitCode).toBe(0);
        expect(previous.stdout).toBe(canonical.stdout);
      }
    }
  });
});
