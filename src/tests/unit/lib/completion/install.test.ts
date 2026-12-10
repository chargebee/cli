import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { __setPlatformForTest } from "../../../../lib/alias.js";
import {
  COMPLETION_LINE_MARKER,
  installCompletion,
  refreshCompletion,
  removeCompletion,
  resolveShell,
  startupLine,
} from "../../../../lib/completion/install.js";
import { completionScript } from "../../../../lib/completion/scripts.js";
import { removeOwnedLines, upsertOwnedLine } from "../../../../lib/shell-profile.js";
import { createEnvPatcher } from "../../../../lib/test-support/_helpers.js";

const env = createEnvPatcher();
let home: string;
let logs: string[];
let origLog: typeof console.log;

const dir = () => join(home, ".chargebee", "cli", "completion");
const fishDir = () => join(home, ".config", "fish", "completions");
const read = (file: string) => readFileSync(file, "utf8");
const ownedLines = (file: string) => read(file).split(/\r?\n/).filter((l) => l.includes(COMPLETION_LINE_MARKER));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cb-completion-install-"));
  env.setHome(home);
  env.set("SHELL", "/bin/zsh");
  env.set("CHARGEBEE_CLI_POWERSHELL_PROFILE", undefined);
  __setPlatformForTest("linux");
  logs = [];
  origLog = console.log;
  console.log = (...a: unknown[]) => logs.push(a.join(" "));
});

afterEach(() => {
  console.log = origLog;
  env.restore();
  __setPlatformForTest(null);
  rmSync(home, { recursive: true, force: true });
});

describe("installCompletion", () => {
  it("zsh: writes _chargebee (header after #compdef) and one guarded line in .zshrc", async () => {
    writeFileSync(join(home, ".zshrc"), "export EDITOR=vim\n");
    const result = await installCompletion();

    const script = join(dir(), "_chargebee");
    expect(result).toEqual({ shell: "zsh", script, profile: join(home, ".zshrc"), changed: true });
    const lines = read(script).split("\n");
    expect(lines[0]).toBe("#compdef chargebee");
    expect(lines[1]).toContain("# chargebee-cli completion script");
    expect(read(script)).toContain(completionScript("zsh").split("\n").slice(1).join("\n"));
    expect(statSync(dir()).mode & 0o777).toBe(0o700);

    const rc = read(join(home, ".zshrc"));
    expect(rc.startsWith("export EDITOR=vim\n")).toBe(true);
    expect(ownedLines(join(home, ".zshrc"))).toEqual([startupLine("zsh", script)!]);
    expect(existsSync(join(home, ".zshrc.chargebee-cli.bak"))).toBe(true);
    expect(logs.join("\n")).toContain("Turned on Tab completion for zsh");
    expect(logs.join("\n")).toContain(`source ${join(home, ".zshrc")}`);
  });

  it("is idempotent: a second run changes nothing and says so", async () => {
    await installCompletion();
    const rc = read(join(home, ".zshrc"));
    logs = [];
    const again = await installCompletion();
    expect(again?.changed).toBe(false);
    expect(read(join(home, ".zshrc"))).toBe(rc);
    expect(logs.join("\n")).toContain("already on");
  });

  it("replaces an older owned line in place, drops duplicates and keeps CRLF", async () => {
    writeFileSync(
      join(home, ".zshrc"),
      `a\r\nsource /old/_chargebee  ${COMPLETION_LINE_MARKER}\r\nb\r\nsource /older  ${COMPLETION_LINE_MARKER}\r\n`,
    );
    await installCompletion();
    const rc = read(join(home, ".zshrc"));
    expect(rc.split("\r\n")[0]).toBe("a");
    expect(rc.split("\r\n")[1]).toBe(startupLine("zsh", join(dir(), "_chargebee"))!);
    expect(rc.split("\r\n")[2]).toBe("b");
    expect(ownedLines(join(home, ".zshrc"))).toHaveLength(1);
    expect(rc).not.toMatch(/[^\r]\n/);
  });

  it("bash: sources chargebee.bash from the file alias uses (macOS login file when no .bashrc)", async () => {
    env.set("SHELL", "/bin/bash");
    __setPlatformForTest("darwin");
    const result = await installCompletion();
    expect(result?.profile).toBe(join(home, ".bash_profile"));
    const script = join(dir(), "chargebee.bash");
    expect(read(script)).toContain("complete -o nospace -F __chargebee_complete cb");
    expect(ownedLines(join(home, ".bash_profile"))).toEqual([`if [ -r '${script}' ]; then . '${script}'; fi  ${COMPLETION_LINE_MARKER}`]);
  });

  it("bash in Git Bash on Windows: the startup line uses forward slashes", () => {
    __setPlatformForTest("win32");
    expect(startupLine("bash", "C:\\Users\\a b\\.chargebee\\cli\\completion\\chargebee.bash")).toBe(
      `if [ -r 'C:/Users/a b/.chargebee/cli/completion/chargebee.bash' ]; then . 'C:/Users/a b/.chargebee/cli/completion/chargebee.bash'; fi  ${COMPLETION_LINE_MARKER}`,
    );
  });

  it("quotes a path with a single quote for each shell", () => {
    expect(startupLine("bash", "/h/it's/x")).toContain(`'/h/it'\\''s/x'`);
    expect(startupLine("powershell", "C:\\it's\\x.ps1")).toBe(
      `if (Test-Path -LiteralPath 'C:\\it''s\\x.ps1') { . 'C:\\it''s\\x.ps1' }  ${COMPLETION_LINE_MARKER}`,
    );
  });

  it("fish: writes chargebee.fish and cb.fish to the autoloaded folder and edits no startup file", async () => {
    env.set("SHELL", "/usr/bin/fish");
    const result = await installCompletion();
    expect(result?.profile).toBeNull();
    expect(read(join(fishDir(), "chargebee.fish"))).toContain("__chargebee_prepare_completions");
    expect(read(join(fishDir(), "cb.fish"))).toContain("complete -c cb --wraps chargebee");
    expect(existsSync(join(home, ".config", "fish", "conf.d"))).toBe(false);
    expect(logs.join("\n")).toContain("Open a new fish shell");
  });

  it("fish: refuses to overwrite a completion file someone else wrote", async () => {
    env.set("SHELL", "/usr/bin/fish");
    mkdirSync(fishDir(), { recursive: true });
    writeFileSync(join(fishDir(), "chargebee.fish"), "complete -c chargebee -a mine\n");
    await expect(installCompletion()).rejects.toThrow("was not written by the Chargebee CLI");
    expect(read(join(fishDir(), "chargebee.fish"))).toBe("complete -c chargebee -a mine\n");
  });

  it("PowerShell on Windows: dot-sources chargebee.ps1 from the profile the installer names", async () => {
    env.set("SHELL", undefined);
    __setPlatformForTest("win32");
    const profile = join(home, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1");
    env.set("CHARGEBEE_CLI_POWERSHELL_PROFILE", "C:\\Users\\x\\profile.ps1");
    expect(resolveShell()).toBe("powershell");
    env.set("CHARGEBEE_CLI_POWERSHELL_PROFILE", undefined);
    mkdirSync(join(home, "Documents", "PowerShell"), { recursive: true });
    const result = await installCompletion();
    expect(result?.profile).toBe(profile);
    expect(read(join(dir(), "chargebee.ps1"))).toContain("Register-ArgumentCompleter -CommandName 'cb'");
    expect(ownedLines(profile)[0]).toStartWith("if (Test-Path -LiteralPath ");
    // Windows PowerShell 5.1 reads a BOM-less file as ANSI: keep it ASCII.
    expect(/^[\x00-\x7f]*$/.test(read(join(dir(), "chargebee.ps1")))).toBe(true);
  });

  it("PowerShell 7 on macOS/Linux: uses ~/.config/powershell", async () => {
    const result = await installCompletion("powershell");
    expect(result?.profile).toBe(join(home, ".config", "powershell", "Microsoft.PowerShell_profile.ps1"));
  });

  it("zsh with ZDOTDIR: edits $ZDOTDIR/.zshrc, and remove finds it there", async () => {
    const zdot = join(home, ".config", "zsh");
    env.set("ZDOTDIR", zdot);
    const result = await installCompletion();
    expect(result?.profile).toBe(join(zdot, ".zshrc"));
    expect(ownedLines(join(zdot, ".zshrc"))).toHaveLength(1);
    expect(existsSync(join(home, ".zshrc"))).toBe(false);

    await removeCompletion();
    expect(ownedLines(join(zdot, ".zshrc"))).toHaveLength(0);
  });

  it("fish with XDG_CONFIG_HOME: writes, refreshes and removes under it", async () => {
    env.set("SHELL", "/usr/bin/fish");
    env.set("XDG_CONFIG_HOME", join(home, "xdg"));
    const xdgFish = join(home, "xdg", "fish", "completions");
    await installCompletion();
    expect(existsSync(join(xdgFish, "chargebee.fish"))).toBe(true);
    expect(existsSync(join(xdgFish, "cb.fish"))).toBe(true);
    expect(existsSync(fishDir())).toBe(false);

    writeFileSync(join(xdgFish, "cb.fish"), "# chargebee-cli completion script (stale)\n");
    const refreshed = await refreshCompletion();
    expect(refreshed.find((r) => r.file === join(xdgFish, "cb.fish"))?.changed).toBe(true);

    await removeCompletion();
    expect(existsSync(join(xdgFish, "chargebee.fish"))).toBe(false);
  });

  it("macOS bash: remove clears the line from both ~/.bashrc and the login file", async () => {
    __setPlatformForTest("darwin");
    writeFileSync(join(home, ".bash_profile"), "export PATH=/x:$PATH\n");
    const result = await installCompletion("bash");
    expect(result?.profile).toBe(join(home, ".bash_profile"));
    // An earlier rule put the line in ~/.bashrc.
    writeFileSync(join(home, ".bashrc"), `${startupLine("bash", result!.script)!}\n`);

    await removeCompletion("bash");
    expect(ownedLines(join(home, ".bash_profile"))).toHaveLength(0);
    expect(ownedLines(join(home, ".bashrc"))).toHaveLength(0);
    expect(logs.join("\n")).toContain(`Removed its line from: ${join(home, ".bashrc")}`);
  });

  it("--shell wins over $SHELL and an unknown shell is refused", async () => {
    const result = await installCompletion("bash");
    expect(result?.shell).toBe("bash");
    expect(existsSync(join(home, ".zshrc"))).toBe(false);
    expect(() => resolveShell("tcsh")).toThrow('Unknown shell "tcsh"');
  });

  it("explains what to pass when no shell is detected", async () => {
    env.set("SHELL", "/bin/tcsh");
    expect(await installCompletion()).toBeNull();
    expect(logs.join("\n")).toContain("chargebee completion install --shell <zsh|bash|fish|powershell>");
  });
});

describe("removeCompletion", () => {
  it("deletes the script and the startup line, leaving the rest of the file", async () => {
    writeFileSync(join(home, ".zshrc"), "export A=1\n");
    await installCompletion();
    logs = [];
    expect(await removeCompletion()).toEqual({ shell: "zsh", removed: true });
    expect(existsSync(join(dir(), "_chargebee"))).toBe(false);
    expect(read(join(home, ".zshrc"))).toBe("export A=1\n");
    expect(logs.join("\n")).toContain("Turned off Tab completion for zsh");
  });

  it("fish: deletes both files but keeps a file someone else wrote", async () => {
    env.set("SHELL", "/usr/bin/fish");
    await installCompletion();
    writeFileSync(join(fishDir(), "cb.fish"), "complete -c cb -a mine\n");
    expect(await removeCompletion()).toEqual({ shell: "fish", removed: true });
    expect(existsSync(join(fishDir(), "chargebee.fish"))).toBe(false);
    expect(read(join(fishDir(), "cb.fish"))).toBe("complete -c cb -a mine\n");
  });

  it("says so when nothing is installed", async () => {
    expect(await removeCompletion("bash")).toEqual({ shell: "bash", removed: false });
    expect(logs.join("\n")).toContain("Tab completion for bash is not installed");
  });

  it("returns null when no shell is detected", async () => {
    env.set("SHELL", undefined);
    expect(await removeCompletion()).toBeNull();
  });
});

describe("refreshCompletion", () => {
  it("rewrites installed scripts of every shell and never creates one", async () => {
    await installCompletion("zsh");
    await installCompletion("fish");
    writeFileSync(join(dir(), "_chargebee"), "#compdef chargebee\n# chargebee-cli completion script: old\n");
    const rcBefore = read(join(home, ".zshrc"));

    logs = [];
    const refreshed = await refreshCompletion();
    expect(refreshed.map((r) => [r.shell, r.changed])).toEqual([
      ["zsh", true],
      ["fish", false],
      ["fish", false],
    ]);
    expect(read(join(dir(), "_chargebee"))).toContain("_chargebee()");
    expect(existsSync(join(dir(), "chargebee.bash"))).toBe(false);
    expect(read(join(home, ".zshrc"))).toBe(rcBefore);
    expect(logs.join("\n")).toContain(`Updated: ${join(dir(), "_chargebee")}`);
  });

  it("leaves files it did not write and reports when there is nothing to refresh", async () => {
    mkdirSync(fishDir(), { recursive: true });
    writeFileSync(join(fishDir(), "chargebee.fish"), "complete -c chargebee -a mine\n");
    expect(await refreshCompletion()).toEqual([]);
    expect(read(join(fishDir(), "chargebee.fish"))).toBe("complete -c chargebee -a mine\n");
    expect(logs.join("\n")).toContain("No installed completion scripts to refresh.");
  });

  it("skips a script it cannot read", async () => {
    mkdirSync(join(dir(), "chargebee.bash"), { recursive: true });
    expect(await refreshCompletion()).toEqual([]);
  });
});

describe("owned startup lines", () => {
  const owned = (l: string) => l.includes("#owned");

  it("adds to a missing file and to one without a trailing newline", async () => {
    const file = join(home, "rc");
    expect(await upsertOwnedLine(file, owned, "x #owned")).toBe("added");
    expect(read(file)).toBe("x #owned\n");
    writeFileSync(file, "a");
    expect(await upsertOwnedLine(file, owned, "x #owned")).toBe("added");
    expect(read(file)).toBe("a\nx #owned\n");
  });

  it("removeOwnedLines: null for a missing file, false when nothing is owned", async () => {
    expect(await removeOwnedLines(join(home, "missing"), owned)).toBeNull();
    writeFileSync(join(home, "rc"), "a\n");
    expect(await removeOwnedLines(join(home, "rc"), owned)).toBe(false);
  });
});
