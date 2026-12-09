import { basename } from "node:path";
import type { Command } from "commander";

import { completionScript, type Shell } from "../lib/completion/scripts.js";
import { SHELLS } from "../lib/completion/resolve.js";
import { sectionTitle } from "../lib/help-style.js";
import { diagnostic, exitCommand, jsonResult } from "../lib/output.js";
import { setCommandGroup } from "./help.js";

function detectShell(): Shell | undefined {
  if (process.platform === "win32") return "powershell";
  const name = basename(process.env.SHELL ?? "");
  return (SHELLS as readonly string[]).includes(name) ? (name as Shell) : undefined;
}

export function registerCompletionCommand(program: Command): void {
  const completion = program
    .command("completion")
    .description("Print the shell completion script (bash, zsh, fish, powershell)")
    .argument("[shell]", `Shell: ${SHELLS.join(", ")} (default: detected from $SHELL)`)
    .addHelpText(
      "after",
      `\n${sectionTitle("EXAMPLES")}\n` +
        "  chargebee completion zsh > ~/.chargebee/cli/completion.zsh\n" +
        "  echo 'source ~/.chargebee/cli/completion.zsh' >> ~/.zshrc\n",
    )
    .action((shellArg: string | undefined) => {
      const shell = shellArg ?? detectShell();
      if (!shell || !(SHELLS as readonly string[]).includes(shell)) {
        diagnostic(
          shellArg
            ? `Unknown shell "${shellArg}". Use one of: ${SHELLS.join(", ")}.`
            : `Could not detect your shell. Pass one of: ${SHELLS.join(", ")}.`,
        );
        exitCommand(1);
        return;
      }
      const text = completionScript(shell as Shell);
      if (jsonResult({ shell, script: text })) return;
      process.stdout.write(text);
    });
  setCommandGroup(completion, "more");
}
