import { Option, type Command } from "commander";

import { detectShellTarget } from "../lib/alias.js";
import { completionScript, type Shell } from "../lib/completion/scripts.js";
import { SHELLS } from "../lib/completion/resolve.js";
import { sectionTitle } from "../lib/help-style.js";
import { diagnostic, exitCommand, jsonResult } from "../lib/output.js";
import { setCommandGroup } from "./help.js";

/** Same rule as the alias writer: a known $SHELL wins (Git Bash sets it on Windows); PowerShell is the Windows fallback. */
function detectShell(): Shell | undefined {
  return detectShellTarget()?.shell;
}

function shellOption(): Option {
  return new Option("--shell <shell>", "Shell (default: detected from $SHELL)").choices(SHELLS);
}

export function registerCompletionCommand(program: Command): void {
  const completion = program
    .command("completion")
    .description("Set up Tab completion for chargebee commands")
    .argument("[shell]", `Print the script for: ${SHELLS.join(", ")} (default: detected from $SHELL)`)
    .addHelpText(
      "after",
      `\n${sectionTitle("EXAMPLES")}\n` +
        "  chargebee completion install    # turn it on for your shell\n" +
        "  chargebee completion remove     # turn it off\n" +
        "  chargebee completion zsh        # print the script, to load it yourself\n",
    )
    .action((shellArg: string | undefined) => {
      const shell = shellArg ?? detectShell();
      if (!shell || !(SHELLS as readonly string[]).includes(shell)) {
        diagnostic(
          shellArg
            ? `Unknown shell "${shellArg}". Use one of: ${SHELLS.join(", ")}, or install / remove.`
            : `Could not detect your shell. Pass one of: ${SHELLS.join(", ")}.`,
        );
        exitCommand(1);
        return;
      }
      const text = completionScript(shell as Shell);
      if (jsonResult({ shell, script: text })) return;
      process.stdout.write(text);
    });

  completion
    .command("install")
    .description("Turn on Tab completion: write the script and load it from your shell's startup file")
    .addOption(shellOption())
    .action(async (opts: { shell?: string }) => {
      const { installCompletion } = await import("../lib/completion/install.js");
      await installCompletion(opts.shell);
    });

  completion
    .command("remove")
    .description("Turn off Tab completion: delete the script and its startup-file line")
    .addOption(shellOption())
    .action(async (opts: { shell?: string }) => {
      const { removeCompletion } = await import("../lib/completion/install.js");
      await removeCompletion(opts.shell);
    });

  // Run by `chargebee update`, the installers and npm's postinstall with the
  // newly installed CLI, so installed scripts match the version in use.
  completion
    .command("refresh", { hidden: true })
    .description("Rewrite installed completion scripts with this version's")
    .action(async () => {
      const { refreshCompletion } = await import("../lib/completion/install.js");
      await refreshCompletion();
    });

  setCommandGroup(completion, "more");
}
