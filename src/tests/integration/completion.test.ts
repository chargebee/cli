import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildProgram } from "../../program.js";
import { completionResponse, isCompletionRequest } from "../../lib/completion/index.js";
import { resolveCompletion, unquote } from "../../lib/completion/resolve.js";
import { completionScript } from "../../lib/completion/scripts.js";
import { Directive } from "../../lib/completion/types.js";
import { __setPlatformForTest } from "../../lib/alias.js";
import { listProfileNames } from "../../lib/config/profiles.js";
import { createEnvPatcher, runCli } from "../../lib/test-support/_helpers.js";

const program = buildProgram("0.0.0-test");
const complete = (...words: string[]) => resolveCompletion(program, words);
const values = (...words: string[]) => complete(...words).candidates.map((c) => c.value);

describe("shell completion", () => {
  const env = createEnvPatcher();
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cb-completion-"));
    env.set("CHARGEBEE_CONFIG_DIR", dir);
    mkdirSync(join(dir, "profiles"));
    // Contents are never read: a corrupt or keychain-backed file still lists.
    writeFileSync(join(dir, "profiles", "test-site.json"), "{ not json");
    writeFileSync(join(dir, "profiles", "live-site.json"), JSON.stringify({ site: "x", api_key_source: "keychain" }));
    writeFileSync(join(dir, "profiles", "bad name.json"), "{}");
    writeFileSync(join(dir, "profiles", "notes.txt"), "");
  });

  afterEach(() => {
    env.restore();
    rmSync(dir, { recursive: true, force: true });
  });

  describe("commands", () => {
    it("completes top-level commands and resource groups", () => {
      expect(values("cus")).toEqual(["customer", "customer-entitlement"]);
      const root = values("");
      expect(root).toContain("auth");
      expect(root).toContain("completion");
      expect(root).not.toContain("whoami");
      expect(root).not.toContain("__telemetry-flush");
      expect(complete("").directive).toBe(Directive.NoFileComp);
    });

    it("completes operations with descriptions", () => {
      expect(complete("customer", "cr").candidates).toEqual([{ value: "create", description: "Create a customer" }]);
    });

    it("offers a legacy alias only when the canonical name does not match", () => {
      expect(values("item_f")).toEqual(["item_family"]);
      expect(values("item-f")).toEqual(["item-family"]);
      expect(values("item")).not.toContain("item_family");
      expect(values("auth", "wh")).toEqual(["whoami"]);
      expect(values("item_family", "li")).toEqual(["list"]);
    });

    it("completes after the implicit help command", () => {
      expect(values("help", "cust")).toEqual(["customer", "customer-entitlement"]);
      expect(values("customer", "help", "cr")).toEqual(["create"]);
      expect(values("help", "customer", "")).toEqual([]);
    });
  });

  describe("options", () => {
    it("lists the command's visible options and the root globals", () => {
      const options = values("customer", "create", "--");
      expect(options).toEqual(["--data", "--code-sample", "--allow-write", "--help", "--json", "--use-profile"]);
      expect(options).not.toContain("--pc-version");
      expect(options).not.toContain("--yes");
      expect(options).not.toContain("--version");
      expect(values("customer", "create", "-")).toContain("-d");
      expect(values("--js")).toEqual(["--json"]);
    });

    it("completes profile names without reading profile files or the keychain", () => {
      expect(listProfileNames()).toEqual(["live-site", "test-site"]);
      expect(values("customer", "list", "--use-profile", "")).toEqual(["live-site", "test-site"]);
      expect(values("--use-profile=te")).toEqual(["test-site"]);
      expect(values("auth", "switch", "")).toEqual(["live-site", "test-site"]);
      expect(values("auth", "remove", "l")).toEqual(["live-site"]);
      expect(values("auth", "rename", "")).toEqual(["live-site", "test-site"]);
      expect(values("auth", "rename", "live-site", "")).toEqual([]);
    });

    it("returns no profiles when the profiles directory is missing", () => {
      rmSync(join(dir, "profiles"), { recursive: true });
      expect(listProfileNames()).toEqual([]);
    });

    it("completes option values", () => {
      expect(values("customer", "create", "-s", "")).toEqual(["curl", "python", "nodejs", "go", "java", "php", "ruby", "dotnet", "list"]);
      expect(values("auth", "add", "--region", "")).toEqual(["us", "eu", "au"]);
      expect(values("update", "--channel", "b")).toEqual(["beta"]);
      expect(complete("skills", "add", "--path", "").directive).toBe(Directive.FilterDirs);
      expect(values("listen", "--forward-to", "")).toEqual([]);
      expect(values("--version=")).toEqual([]);
      expect(values("--nope=x")).toEqual([]);
    });

    it("skips an option value while scanning", () => {
      expect(values("--use-profile", "test-site", "cus")).toEqual(["customer", "customer-entitlement"]);
      expect(values("customer", "create", "--code-sample", "python", "--al")).toEqual(["--allow-write"]);
      expect(values("--json", "customer", "cr")).toEqual(["create"]);
      expect(values("customer", "--unknown", "cr")).toEqual(["create"]);
    });
  });

  describe("-d keys", () => {
    it("completes keys for the operation with NoSpace", () => {
      const result = complete("customer", "create", "-d", "first_");
      expect(result.candidates.map((c) => c.value)).toEqual(["first_name="]);
      expect(result.directive).toBe(Directive.NoFileComp | Directive.NoSpace);
    });

    it("completes enum values as whole words, with a space", () => {
      const result = complete("customer", "create", "-d", "auto_collection=o");
      expect(result.candidates.map((c) => c.value)).toEqual(["auto_collection=on", "auto_collection=off"]);
      expect(result.directive).toBe(Directive.NoFileComp);
    });

    it("keeps completing keys for later words of the variadic -d", () => {
      expect(values("customer", "create", "-d", "first_name=Ada", "last_")).toEqual(["last_name="]);
      expect(values("customer", "create", "--data=first_name=Ada", "last_")).toEqual(["last_name="]);
      expect(values("customer", "create", "-d", "first_name=Ada", "--allow-write", "")).toEqual([]);
    });

    it("completes list filters", () => {
      expect(values("customer", "list", "-d", "email[is_p")).toEqual(["email[is_present]="]);
    });

    it("offers nothing for operations without parameter metadata or hand-written commands", () => {
      expect(values("customer", "add-promotional-credits", "-d", "")).toEqual([]);
      expect(values("feedback", "--email", "")).toEqual([]);
    });

    it("strips the opening quote zsh and bash pass through", () => {
      expect(values("customer", "create", "-d", "'billing_address[line")).toEqual(["billing_address[line1]=", "billing_address[line2]=", "billing_address[line3]="]);
      expect(values("customer", "create", "-d", "'first_name=Ada'", "last_")).toEqual(["last_name="]);
      expect(unquote('"x"')).toBe("x");
      expect(unquote("'")).toBe("");
      expect(unquote("x")).toBe("x");
    });
  });

  describe("positional arguments", () => {
    it("completes docs resources and operations", () => {
      expect(values("docs", "customer-e")).toEqual(["customer-entitlement"]);
      expect(values("docs", "customer", "cr")).toEqual(["create"]);
      expect(values("docs", "nope", "")).toEqual([]);
      expect(values("docs", "auth", "")).toEqual([]);
    });

    it("completes open shortcuts, alias actions and completion shells", () => {
      expect(values("open", "coupo")).toContain("coupons");
      expect(values("alias", "")).toEqual(["set", "remove", "show"]);
      expect(values("completion", "")).toEqual(["zsh", "bash", "fish", "powershell"]);
      expect(values("completion", "zsh", "")).toEqual([]);
    });

    it("offers nothing for free-form arguments and after --", () => {
      expect(values("customer", "retrieve", "")).toEqual([]);
      expect(values("feedback", "")).toEqual([]);
      expect(values("customer", "create", "--", "")).toEqual([]);
      expect(values("customer", "create", "--", "-d", "x")).toEqual([]);
    });

    it("completes the first argument of a variadic argument list repeatedly", () => {
      expect(values("skills", "remove", "a", "")).toEqual([]);
    });
  });

  describe("request handling", () => {
    it("recognises only `complete --`", () => {
      expect(isCompletionRequest(["node", "cli", "complete", "--", "x"])).toBe(true);
      expect(isCompletionRequest(["node", "cli", "complete"])).toBe(false);
      expect(isCompletionRequest(["node", "cli", "customer", "--"])).toBe(false);
    });

    it("prints value<TAB>description lines and the directive", () => {
      expect(completionResponse(() => program, ["customer", "cr"])).toBe("create\tCreate a customer\n:4\n");
      expect(completionResponse(() => program, ["completion", "z"])).toBe("zsh\n:4\n");
    });

    it("answers :1 instead of throwing", () => {
      expect(completionResponse(() => { throw new Error("boom"); }, ["x"])).toBe(":1\n");
    });

    it("never defines a resource or command named complete", () => {
      expect(program.commands.some((c) => c.name() === "complete" || c.aliases().includes("complete"))).toBe(false);
    });
  });

  describe("scripts", () => {
    it("registers chargebee and the cb alias in every shell", () => {
      expect(completionScript("bash")).toContain("complete -o nospace -F __chargebee_complete chargebee\n");
      expect(completionScript("bash")).toContain("complete -o nospace -F __chargebee_complete cb\n");
      expect(completionScript("zsh")).toContain("compdef _chargebee chargebee");
      expect(completionScript("fish")).toContain("complete -c cb --wraps chargebee");
      expect(completionScript("powershell")).toContain("Register-ArgumentCompleter -CommandName 'cb'");
      for (const shell of ["zsh", "fish", "powershell"] as const) {
        expect(completionScript(shell)).toContain("chargebee complete");
      }
    });

    it("ships cobra's scripts with the Apache-2.0 notice and LF line endings", () => {
      for (const shell of ["zsh", "fish", "powershell"] as const) {
        expect(completionScript(shell)).toContain("Derived from spf13/cobra v1.10.2");
        expect(completionScript(shell)).toContain("Apache License, Version 2.0");
      }
      for (const shell of ["zsh", "bash", "fish", "powershell"] as const) {
        expect(completionScript(shell)).not.toContain("\r");
      }
      // zsh autoloads the file from fpath only if #compdef is the first line.
      expect(completionScript("zsh").startsWith("#compdef chargebee\n")).toBe(true);
    });

    it("keeps the Chargebee changes to cobra's scripts", () => {
      const zsh = completionScript("zsh");
      // Words are (q)-quoted before eval, so 'billing_address[fi and [ survive it.
      expect(zsh).toContain('requestComp="${words[1]} complete -- ${(@q)requestArgs}"');
      // The --option= prefix stops at the first = and is quoted before it reaches eval.
      expect(zsh).toContain(`=~ '^-[^=]*='`);
      expect(zsh).toContain('flagPrefix="-P ${(q)BASH_REMATCH}"');

      const fish = completionScript("fish");
      // The CLI is called directly with the words as arguments; nothing typed is eval'ed.
      expect(fish).not.toContain("eval $requestComp");
      expect(fish).toContain('set -l results ($args[1] complete -- $args[2..-1] "$lastArg" 2> /dev/null)');
      expect(fish).toContain("set -l lastArg (commandline -ct | string unescape)");
      expect(fish).toContain("string match -r -- '^-[^=]*=' \"$lastArg\"");
      expect(fish).toContain("(commandline -t | string unescape | string escape --style=regex)");
      expect(fish).toContain("string split --max 1 \\t -- $__chargebee_comp_results[1]");

      const powershell = completionScript("powershell");
      // Literal prefix match, since -like treats [ as a wildcard.
      expect(powershell).toContain("$_.Name.StartsWith(");
      expect(powershell).not.toContain('$_.Name -like "$WordToComplete*"');
      // An argument array and &, never Invoke-Expression on the typed text.
      expect(powershell).not.toMatch(/^\s*Invoke-Expression/m);
      expect(powershell).toContain("$Out = @(& $Program @RequestArgs 2>$null)");
    });

    const bash = process.platform === "win32" ? null : spawnSync("bash", ["--version"]).status === 0 ? "bash" : null;

    /** Run the bash completion function for `line` against a stub `chargebee` that prints `reply`. */
    function bashComplete(line: string, reply: string, prelude = ""): string[] {
      const stub = `chargebee() { [[ "$1 $2" == "complete --" ]] || return 1; printf '%s' "$REPLY_TEXT"; }`;
      const run = [
        completionScript("bash"),
        stub,
        prelude,
        'COMP_POINT=${#COMP_LINE}',
        "__chargebee_complete",
        'for item in "${COMPREPLY[@]}"; do printf "<%s>\\n" "$item"; done',
      ].join("\n");
      const out = spawnSync(bash!, ["--norc", "--noprofile", "-c", run], {
        encoding: "utf8",
        env: { ...process.env, COMP_LINE: line, REPLY_TEXT: reply },
      });
      expect(out.stderr).toBe("");
      return out.stdout.split("\n").filter(Boolean);
    }

    it.skipIf(!bash)("bash: passes words as arguments and appends a space to a single final candidate", () => {
      expect(bashComplete("chargebee customer cr", "create\tCreate a customer\n:4\n")).toEqual(["<create >"]);
      expect(bashComplete("cb customer ", "create\nlist\n:4\n")).toEqual(["<create>", "<list>"]);
    });

    it.skipIf(!bash)("bash: honours NoSpace and trims the part before = that bash does not replace", () => {
      expect(bashComplete("chargebee customer create -d fi", "first_name=\tstring\n:6\n")).toEqual(["<first_name=>"]);
      expect(bashComplete("chargebee customer create -d auto_collection=o", "auto_collection=on\nauto_collection=off\n:4\n"))
        .toEqual(["<on>", "<off>"]);
      expect(bashComplete("chargebee --use-profile=te", "test-site\n:4\n")).toEqual(["<test-site >"]);
    });

    it.skipIf(!bash)("bash: adds no space inside an open quote, where bash would quote it into the value", () => {
      expect(bashComplete("chargebee customer create -d 'auto_collection=of", "auto_collection=off\n:4\n")).toEqual([
        "<auto_collection=off>",
      ]);
      expect(bashComplete('chargebee "custo', "customer\n:4\n")).toEqual(["<customer>"]);
    });

    it.skipIf(!bash)("bash: shows nothing on an error directive or malformed output", () => {
      expect(bashComplete("chargebee x", ":1\n")).toEqual([]);
      expect(bashComplete("chargebee x", "garbage")).toEqual([]);
    });

    it.skipIf(!bash)("bash: completes directories for FilterDirs", () => {
      const lines = bashComplete(`chargebee skills add --path ${dir}/pro`, ":16\n");
      expect(lines).toEqual([`<${dir}/profiles/>`]);
    });

    it.skipIf(!bash)("bash: completes the value of an --option=value word", () => {
      expect(bashComplete(`chargebee skills add --path=${dir}/pro`, ":16\n")).toEqual([`<${dir}/profiles/>`]);
      expect(bashComplete("chargebee customer create --data=auto_collection=of", "auto_collection=off\n:4\n")).toEqual([
        "<off >",
      ]);
      // Without = in COMP_WORDBREAKS bash replaces the whole word, so the option goes back in front.
      const noEquals = "COMP_WORDBREAKS=$' \\t\\n\"\\'><;|&('";
      expect(bashComplete("chargebee customer create --data=auto_collection=of", "auto_collection=off\n:4\n", noEquals))
        .toEqual(["<--data=auto_collection=off >"]);
      expect(bashComplete(`chargebee skills add --path=${dir}/pro`, ":16\n", noEquals)).toEqual([
        `<--path=${dir}/profiles/>`,
      ]);
    });
  });

  describe("completion command", () => {
    it("prints the script for the named shell", async () => {
      const { stdout, exitCode } = await runCli(["completion", "fish"]);
      expect(exitCode).toBe(0);
      expect(stdout).toContain("complete -c cb --wraps chargebee");
    });

    it("detects the shell from $SHELL", async () => {
      env.set("SHELL", "/usr/local/bin/bash");
      const { stdout, exitCode } = await runCli(["completion"]);
      expect(exitCode).toBe(0);
      expect(stdout).toContain("__chargebee_complete");
    });

    it("prefers a known $SHELL on Windows and falls back to PowerShell", async () => {
      __setPlatformForTest("win32");
      try {
        env.set("SHELL", "/usr/bin/bash"); // Git Bash
        expect((await runCli(["completion"])).stdout).toContain("__chargebee_complete");
        env.set("SHELL", "");
        expect((await runCli(["completion"])).stdout).toContain("Register-ArgumentCompleter");
      } finally {
        __setPlatformForTest(null);
      }
    });

    it("rejects an unknown or undetectable shell", async () => {
      const unknown = await runCli(["completion", "tcsh"]);
      expect(unknown.exitCode).toBe(1);
      expect(unknown.stderr).toContain('Unknown shell "tcsh"');
      env.set("SHELL", "/bin/tcsh");
      const undetected = await runCli(["completion"]);
      expect(undetected.exitCode).toBe(1);
      expect(undetected.stderr).toContain("Could not detect your shell");
    });

    it("returns the script as JSON with --json", async () => {
      const { stdout, exitCode } = await runCli(["--json", "completion", "zsh"]);
      expect(exitCode).toBe(0);
      const parsed = JSON.parse(stdout) as { shell: string; script: string };
      expect(parsed.shell).toBe("zsh");
      expect(parsed.script).toContain("compdef _chargebee chargebee");
    });
  });
});
