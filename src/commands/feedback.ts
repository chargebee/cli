import type { Command } from "commander";

import { humanLog, jsonResult } from "../lib/output.js";
import { peekActiveSiteName } from "../lib/api/sdk.js";
import { FEEDBACK_EXAMPLES, resolveFeedbackMessage } from "../lib/feedback/input.js";
import {
  formatChargebeeCliVersion,
  submitCliFeedback
} from "../lib/feedback/submit.js";
import { setCommandGroup } from "./help.js";
import { sectionTitle } from "../lib/help-style.js";

/**
 * POST a message to BeeHive. The message comes from the argument, from stdin
 * (`-`), or from a prompt when none is given in a terminal.
 * The request carries the configured site name when one is available, and never an API key.
 * Callers that are not the CLI POST the same intake. The public help text does not name that host.
 */
export function registerFeedbackCommand(program: Command): void {
  const feedback = program
    .command("feedback")
    .description("Share feedback about the Chargebee CLI")
    .argument("[message]", "Feedback to send. Omit it to type it at a prompt, or pass - to read it from stdin")
    .option(
      "--email <address>",
      "Email address for us to contact for resolution or more info. Recommended."
    )
    .addHelpText(
      "after",
      `\nSends a feedback message to Chargebee.\n\n${sectionTitle("EXAMPLES")}\n` +
        `${FEEDBACK_EXAMPLES}\n` +
        "  chargebee feedback - --email you@example.com <<'EOF'\n" +
        "  what happened\n" +
        "  EOF\n\n" +
        'Inside "double quotes" your shell runs `backticks` and $(...) and expands\n' +
        "$VAR before the CLI sees the message. Use the prompt, stdin or 'single quotes'.\n"
    )
    .action(async function (
      this: Command,
      message: string | undefined,
      opts: { email?: string }
    ) {
      const version = this.parent?.version();
      if (!version) {
        throw new Error(
          "CLI version is unavailable, so feedback was not sent."
        );
      }
      const resolved = await resolveFeedbackMessage(message, opts);
      if (!resolved) return;

      const siteName = await peekActiveSiteName();
      await submitCliFeedback({
        comments: resolved.text,
        email: resolved.email,
        siteName,
        cliVersion: formatChargebeeCliVersion(version)
      });
      jsonResult({ submitted: true });
      humanLog("Thanks for the feedback! It helps us make the Chargebee CLI better.");
      humanLog(
        resolved.email
          ? `We'll follow up at ${resolved.email} if needed.`
          : "Want a reply? Send it again with --email you@example.com."
      );
    });

  setCommandGroup(feedback, "more");
}
