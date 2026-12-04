import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Command } from "commander";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerFeedbackCommand } from "../../commands/feedback.js";
import { writeConfig } from "../../lib/config/store.js";
import { CLI_FEEDBACK_URL } from "../../lib/feedback/endpoint.js";
import { ONE_LINE_HINT } from "../../lib/feedback/input.js";
import { __resetPromptsForTest, __setPromptsForTest } from "../../lib/prompts.js";
import { __setStdinSource } from "../../lib/stdin.js";
import { takeFeedbackInput } from "../../lib/telemetry/feedback-input.js";
import { runCli, setStdinIsTTY, setStdoutIsTTY } from "../../lib/test-support/_helpers.js";

describe("feedback", () => {
  const prevConfig = process.env.CHARGEBEE_CONFIG_DIR;
  const prevSite = process.env.CHARGEBEE_SITE;
  const prevKey = process.env.CHARGEBEE_API_KEY;
  const originalFetch = globalThis.fetch;
  let dir: string;
  let restoreStdout: () => void;
  let posted: { url: string; init?: RequestInit }[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cb-feedback-"));
    process.env.CHARGEBEE_CONFIG_DIR = dir;
    delete process.env.CHARGEBEE_SITE;
    delete process.env.CHARGEBEE_API_KEY;
    restoreStdout = setStdoutIsTTY(false);
    posted = [];
    takeFeedbackInput();
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      posted.push({ url: String(url), init });
      return new Response(JSON.stringify({ receipt: { id: "receipt-1", status: "accepted" } }), {
        status: 201,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    restoreStdout();
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
    if (prevConfig === undefined) delete process.env.CHARGEBEE_CONFIG_DIR;
    else process.env.CHARGEBEE_CONFIG_DIR = prevConfig;
    if (prevSite === undefined) delete process.env.CHARGEBEE_SITE;
    else process.env.CHARGEBEE_SITE = prevSite;
    if (prevKey === undefined) delete process.env.CHARGEBEE_API_KEY;
    else process.env.CHARGEBEE_API_KEY = prevKey;
  });

  it("requires a message and does not open a form", async () => {
    const { stdout, stderr, exitCode } = await runCli(["feedback"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("A feedback message is required");
    expect(stdout).not.toContain("forms.gle");
    expect(stderr).not.toContain("forms.gle");
    expect(posted).toHaveLength(0);
  });

  it("rejects --url-only", async () => {
    const { exitCode, stderr } = await runCli(["feedback", "--url-only"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("unknown option");
  });

  it("does not print the configured site when the message is missing", async () => {
    await writeConfig({ domain: "acme-test" });
    const { stdout, stderr } = await runCli(["feedback"]);
    expect(stdout).not.toContain("acme-test");
    expect(stderr).not.toContain("acme-test");
  });

  it("is listed in root help", async () => {
    const { stdout } = await runCli(["--help"]);
    expect(stdout).toContain("feedback");
  });

  it("help does not name an internal host", async () => {
    const { stdout } = await runCli(["feedback", "--help"]);
    expect(stdout).not.toContain("apibeehive");
  });

  it("posts the message, optional email, and configured site, and never the API key", async () => {
    process.env.CHARGEBEE_SITE = "acme-test";
    process.env.CHARGEBEE_API_KEY = "test_secret_value";

    const { stdout, exitCode } = await runCli([
      "feedback",
      "list filters are hard to find",
      "--email",
      "dev@example.com",
    ]);

    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe(
      "Thanks for the feedback! It helps us make the Chargebee CLI better.\n" +
        "We'll follow up at dev@example.com if needed."
    );
    expect(stdout).not.toContain("acme-test");
    expect(stdout).not.toContain("test_secret_value");
    expect(posted).toHaveLength(1);
    expect(posted[0].url).toBe(CLI_FEEDBACK_URL);
    const headers = posted[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
    expect(headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(String(posted[0].init?.body));
    expect(body).toEqual({
      comments: "list filters are hard to find",
      email: "dev@example.com",
      site_name: "acme-test",
      cli_version: "chargebee_cli_v0.0.0-test",
    });
    expect(JSON.stringify(body)).not.toContain("test_secret_value");
  });

  it("omits site and email when they are not configured", async () => {
    const { stdout, exitCode } = await runCli(["feedback", "something broke"]);
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe(
      "Thanks for the feedback! It helps us make the Chargebee CLI better.\n" +
        "Want a reply? Send it again with --email you@example.com."
    );
    const body = JSON.parse(String(posted[0].init?.body));
    expect(body.comments).toBe("something broke");
    expect(body.email).toBeUndefined();
    expect(body.site_name).toBeUndefined();
  });

  it("refuses to send when the CLI version is unavailable", async () => {
    const program = new Command().exitOverride();
    registerFeedbackCommand(program);
    await expect(
      program.parseAsync(["feedback", "something broke"], { from: "user" })
    ).rejects.toThrow("CLI version is unavailable, so feedback was not sent.");
    expect(posted).toHaveLength(0);
  });

  it("rejects --email without a message", async () => {
    const { exitCode, stderr } = await runCli(["feedback", "--email", "dev@example.com"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("--email requires a feedback message");
    expect(posted).toHaveLength(0);
  });

  it("rejects a message longer than 4000 characters before sending", async () => {
    const { exitCode, stderr } = await runCli(["feedback", "x".repeat(4001)]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("4000");
    expect(posted).toHaveLength(0);
  });

  it("rejects an invalid email before sending", async () => {
    const { exitCode, stderr } = await runCli(["feedback", "something broke", "--email", "nope"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("--email must be an email address");
    expect(posted).toHaveLength(0);
  });

  it("reports a send failure without mentioning a form", async () => {
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
    const { exitCode, stderr } = await runCli(["feedback", "something broke"]);
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("Could not send feedback");
    expect(stderr).not.toContain("forms.gle");
  });

  function postedBody(): Record<string, unknown> {
    expect(posted).toHaveLength(1);
    return JSON.parse(String(posted[0].init?.body));
  }

  it("missing-message help shows the prompt, stdin and single-quote forms, not double quotes", async () => {
    const { stderr } = await runCli(["feedback"]);
    expect(stderr).toContain("chargebee feedback - < note.txt");
    expect(stderr).toContain("chargebee feedback 'what happened'");
    expect(stderr).not.toContain('chargebee feedback "');
  });

  it("help explains what the shell does to double quotes", async () => {
    const { stdout } = await runCli(["feedback", "--help"]);
    expect(stdout).toContain("chargebee feedback - < note.txt");
    expect(stdout).toContain("<<'EOF'");
    // The shell closes the heredoc only on a line that is exactly EOF, so a copied example must not indent it.
    expect(stdout.split("\n")).toContain("EOF");
    expect(stdout).toContain('Inside "double quotes" your shell runs `backticks`');
    expect(stdout).not.toContain('chargebee feedback "');
  });

  it("refuses to prompt in --json mode", async () => {
    const restoreStdin = setStdinIsTTY(true);
    const restoreOut = setStdoutIsTTY(true);
    try {
      const { exitCode, stderr } = await runCli(["feedback", "--json"]);
      expect(exitCode).not.toBe(0);
      expect(JSON.parse(stderr).error.message).toContain("A feedback message is required");
      expect(posted).toHaveLength(0);
    } finally {
      restoreOut();
      restoreStdin();
    }
  });

  describe("from stdin (-)", () => {
    afterEach(() => __setStdinSource(null));

    function stdin(text: string): void {
      __setStdinSource(async function* () {
        yield text;
      });
    }

    it("sends stdin text exactly, backticks and $ included", async () => {
      const message = "when using the `listen` command, I get `Error: x`; costs $10 $(not run)";
      stdin(`\n${message}\n`);
      const { exitCode } = await runCli(["feedback", "-", "--email", "dev@example.com"]);
      expect(exitCode).toBe(0);
      const body = postedBody();
      expect(body.comments).toBe(message);
      expect(body.email).toBe("dev@example.com");
      expect(takeFeedbackInput()).toEqual({ input: "stdin", warned: false });
    });

    it("errors on empty stdin and sends nothing", async () => {
      stdin("  \n");
      const { exitCode, stderr } = await runCli(["feedback", "-"]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("No feedback message on stdin");
      expect(posted).toHaveLength(0);
    });

    it("applies the 4000-character cap", async () => {
      stdin("x".repeat(4001));
      const { exitCode, stderr } = await runCli(["feedback", "-"]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("4000");
      expect(posted).toHaveLength(0);
    });
  });

  describe("shell-substitution warning (argument form)", () => {
    const mangled = "when using the  command, I get ; there's also no option";

    it("warns on stderr and still sends without a terminal", async () => {
      const { exitCode, stderr } = await runCli(["feedback", mangled]);
      expect(exitCode).toBe(0);
      expect(stderr).toContain("your shell may have changed this feedback message");
      expect(stderr).toContain("chargebee feedback -");
      expect(postedBody().comments).toBe(mangled);
      expect(takeFeedbackInput()).toEqual({ input: "arg", warned: true });
    });

    it("does not warn on ordinary text", async () => {
      const { stderr } = await runCli(["feedback", "It broke.  Then it worked; odd."]);
      expect(stderr).not.toContain("shell may have changed");
      expect(takeFeedbackInput()).toEqual({ input: "arg", warned: false });
    });

    describe("in a terminal", () => {
      let restore: Array<() => void> = [];
      let confirms: Array<Record<string, unknown>>;
      let cancels: string[];

      beforeEach(() => {
        restore = [setStdinIsTTY(true), setStdoutIsTTY(true)];
        confirms = [];
        cancels = [];
      });

      afterEach(() => {
        __resetPromptsForTest();
        for (const r of restore.reverse()) r();
      });

      function answer(value: boolean): void {
        __setPromptsForTest({
          confirm: async (opts: Record<string, unknown>) => {
            confirms.push(opts);
            return value;
          },
          cancel: (msg: string) => {
            cancels.push(msg);
          },
        });
      }

      it("asks before sending and sends on yes", async () => {
        answer(true);
        const { exitCode, stderr } = await runCli(["feedback", mangled]);
        expect(exitCode).toBe(0);
        expect(confirms).toHaveLength(1);
        expect(confirms[0].initialValue).toBe(false);
        expect(stderr).toContain(mangled);
        expect(postedBody().comments).toBe(mangled);
      });

      it("sends nothing on no and points at the prompt", async () => {
        answer(false);
        const { exitCode } = await runCli(["feedback", mangled]);
        expect(exitCode).toBe(0);
        expect(posted).toHaveLength(0);
        expect(cancels[0]).toContain("Run `chargebee feedback` with no message");
      });
    });
  });

  describe("prompt (no message, in a terminal)", () => {
    const cancelled = Symbol("cancelled");
    let restore: Array<() => void> = [];
    let asked: string[];
    let cancels: string[];

    beforeEach(() => {
      restore = [setStdinIsTTY(true), setStdoutIsTTY(true)];
      asked = [];
      cancels = [];
    });

    afterEach(() => {
      __resetPromptsForTest();
      for (const r of restore.reverse()) r();
    });

    function answers(message: unknown, email: unknown = ""): void {
      __setPromptsForTest({
        text: async (opts: { message: string; validate: (v: string | undefined) => string | undefined }) => {
          if (opts.message.startsWith("What happened?")) {
            asked.push("message");
            expect(opts.message).toContain(ONE_LINE_HINT);
            expect(opts.validate("   ")).toContain("Enter a message");
            expect(opts.validate("x".repeat(4001))).toContain("4000");
            expect(opts.validate("ok")).toBeUndefined();
            return message;
          }
          asked.push("email");
          expect(opts.validate("nope")).toContain("email address");
          expect(opts.validate("")).toBeUndefined();
          expect(opts.validate("dev@example.com")).toBeUndefined();
          return email;
        },
        isCancel: (v: unknown) => v === cancelled,
        cancel: (msg: string) => {
          cancels.push(msg);
        },
      });
    }

    it("sends the typed message and the optional email", async () => {
      const typed = "ran `chargebee listen` and got $(failed): unable to verify the first certificate";
      answers(`  ${typed}  `, "dev@example.com");
      const { exitCode, stdout } = await runCli(["feedback"]);
      expect(exitCode).toBe(0);
      expect(asked).toEqual(["message", "email"]);
      const body = postedBody();
      expect(body.comments).toBe(typed);
      expect(body.email).toBe("dev@example.com");
      expect(stdout).toContain("We'll follow up at dev@example.com");
      expect(takeFeedbackInput()).toEqual({ input: "prompt", warned: false });
    });

    it("leaves the email out when it is left blank", async () => {
      answers("something broke", "");
      await runCli(["feedback"]);
      expect(postedBody().email).toBeUndefined();
    });

    it("does not ask for an email given with --email", async () => {
      answers("something broke");
      await runCli(["feedback", "--email", "dev@example.com"]);
      expect(asked).toEqual(["message"]);
      expect(postedBody().email).toBe("dev@example.com");
    });

    it("checks --email before asking for the message", async () => {
      answers("something broke");
      const { exitCode, stderr } = await runCli(["feedback", "--email", "nope"]);
      expect(exitCode).not.toBe(0);
      expect(stderr).toContain("--email must be an email address");
      expect(asked).toEqual([]);
    });

    it("sends nothing when the message prompt is cancelled", async () => {
      answers(cancelled);
      const { exitCode } = await runCli(["feedback"]);
      expect(exitCode).toBe(0);
      expect(posted).toHaveLength(0);
      expect(cancels).toEqual(["Feedback not sent."]);
    });

    it("sends nothing when the email prompt is cancelled", async () => {
      answers("something broke", cancelled);
      const { exitCode } = await runCli(["feedback"]);
      expect(exitCode).toBe(0);
      expect(posted).toHaveLength(0);
      expect(cancels).toEqual(["Feedback not sent."]);
    });
  });
});
