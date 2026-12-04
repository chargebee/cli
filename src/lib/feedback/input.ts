import { diagnostic } from "../output.js";
import { canPrompt, cancel, confirm, isCancel, text } from "../prompts.js";
import { readStdinText } from "../stdin.js";
import {
  recordFeedbackInput,
  recordFeedbackWarning,
  type FeedbackInput,
} from "../telemetry/feedback-input.js";

export const FEEDBACK_MAX_CHARS = 4000;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The message argument that means "read the message from stdin". */
export const STDIN_MARKER = "-";

export const FEEDBACK_EXAMPLES =
  "  chargebee feedback                  # type it at a prompt (one line)\n" +
  "  chargebee feedback - < note.txt     # read it from a file or a pipe\n" +
  "  chargebee feedback 'what happened'  # single quotes keep ` and $ as typed";

const SHELL_NOTE =
  'Inside "double quotes" your shell runs `backticks` and $(...) and expands $VAR before the CLI sees the message.';

/**
 * Signs that the shell replaced part of the message with empty output:
 * two spaces between words (not after sentence punctuation), or a space
 * before a lone `;` `,` `:` or `.` ("when using the  command, I get ;").
 */
const DOUBLE_SPACE = /[^\s.!?:;,] {2,}\S/;
const SPACE_BEFORE_PUNCTUATION = /\S +[;,:.](\s|$)/;

export function looksChangedByShell(message: string): boolean {
  return DOUBLE_SPACE.test(message) || SPACE_BEFORE_PUNCTUATION.test(message);
}

export function isValidEmail(value: string): boolean {
  return EMAIL_RE.test(value);
}

export interface FeedbackMessage {
  text: string;
  email?: string;
  input: FeedbackInput;
}

function missingMessage(email: string | undefined): Error {
  return new Error(
    (email ? "--email requires a feedback message." : "A feedback message is required.") +
      "\n\n" +
      FEEDBACK_EXAMPLES,
  );
}

function checkLength(message: string): void {
  if (message.length > FEEDBACK_MAX_CHARS) {
    throw new Error(`Feedback must be ${FEEDBACK_MAX_CHARS} characters or fewer.`);
  }
}

function notSent(): null {
  cancel("Feedback not sent.");
  return null;
}

/** Shown with the message prompt: it is one line, and multi-line output belongs on stdin. */
export const ONE_LINE_HINT =
  "One line: Enter sends. For multi-line output, cancel and use `chargebee feedback - < file`.";

async function promptForMessage(): Promise<string | null> {
  const value = await text({
    message: `What happened?\n${ONE_LINE_HINT}`,
    validate: (v: string | undefined) => {
      const trimmed = v?.trim() ?? "";
      if (!trimmed) return "Enter a message, or press Ctrl+C to cancel.";
      if (trimmed.length > FEEDBACK_MAX_CHARS) {
        return `Keep it to ${FEEDBACK_MAX_CHARS} characters or fewer (now ${trimmed.length}).`;
      }
      return undefined;
    },
  });
  if (isCancel(value)) return null;
  return String(value).trim();
}

/** Ask for an optional contact email. Returns "" for none, null when cancelled. */
async function promptForEmail(): Promise<string | null> {
  const value = await text({
    message: "Email for a reply (optional)",
    placeholder: "you@example.com, or leave blank",
    validate: (v: string | undefined) => {
      const trimmed = v?.trim() ?? "";
      return trimmed && !isValidEmail(trimmed) ? "Enter an email address, or leave it blank." : undefined;
    },
  });
  if (isCancel(value)) return null;
  return String(value ?? "").trim();
}

/**
 * The argument form went through the shell. When it looks changed, ask before
 * sending in a terminal; otherwise warn on stderr and send.
 * Returns false when the user chose not to send.
 */
async function confirmShellSafe(message: string): Promise<boolean> {
  if (!looksChangedByShell(message)) return true;
  recordFeedbackWarning();
  if (!canPrompt()) {
    diagnostic(
      "Warning: your shell may have changed this feedback message. " +
        "Next time, use `chargebee feedback -` with the message on stdin.",
    );
    return true;
  }
  const preview = message.length > 300 ? `${message.slice(0, 300)}…` : message;
  diagnostic(`\nThis message may be missing text. ${SHELL_NOTE}\n\n  ${preview}\n`);
  const ok = await confirm({ message: "Send it as is?", initialValue: false });
  if (isCancel(ok) || !ok) {
    cancel("Feedback not sent. Run `chargebee feedback` with no message to type it at a prompt.");
    return false;
  }
  return true;
}

/**
 * Resolve the feedback message and email from the argument, stdin (`-`) or a
 * prompt. Returns null when the user cancelled; throws on invalid input.
 */
export async function resolveFeedbackMessage(
  arg: string | undefined,
  opts: { email?: string },
): Promise<FeedbackMessage | null> {
  if (opts.email && !isValidEmail(opts.email)) {
    throw new Error("--email must be an email address.");
  }

  if (arg === STDIN_MARKER) {
    if (process.stdin.isTTY) diagnostic("Type or paste your feedback, then press Ctrl+D on a new line.");
    const message = (await readStdinText()).trim();
    if (!message) throw new Error("No feedback message on stdin.\n\n" + FEEDBACK_EXAMPLES);
    checkLength(message);
    recordFeedbackInput("stdin");
    return { text: message, email: opts.email, input: "stdin" };
  }

  const fromArg = arg?.trim() ?? "";
  if (fromArg) {
    checkLength(fromArg);
    recordFeedbackInput("arg");
    if (!(await confirmShellSafe(fromArg))) return null;
    return { text: fromArg, email: opts.email, input: "arg" };
  }

  if (!canPrompt()) throw missingMessage(opts.email);

  recordFeedbackInput("prompt");
  const message = await promptForMessage();
  if (message === null) return notSent();
  let email = opts.email;
  if (!email) {
    const answer = await promptForEmail();
    if (answer === null) return notSent();
    email = answer || undefined;
  }
  return { text: message, email, input: "prompt" };
}
