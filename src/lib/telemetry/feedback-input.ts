/**
 * Shared, dependency-free slot for how `chargebee feedback` got its message.
 *
 * Lives in its own module (importing nothing) so the command can record it
 * without importing the recorder. The recorder reads it at finalize time.
 * Only the input mode and whether the shell-substitution warning fired are
 * recorded, never the message.
 */
export type FeedbackInput = "arg" | "prompt" | "stdin";

let _input: FeedbackInput | undefined;
let _warned = false;

/** Record how the message was supplied (last call wins). */
export function recordFeedbackInput(input: FeedbackInput): void {
  _input = input;
}

/** Record that the message looked changed by the shell and the user was warned. */
export function recordFeedbackWarning(): void {
  _warned = true;
}

/** Read and clear the recorded values. */
export function takeFeedbackInput(): { input?: FeedbackInput; warned: boolean } {
  const value = { input: _input, warned: _warned };
  _input = undefined;
  _warned = false;
  return value;
}
