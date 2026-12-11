import { staleSkillHint } from "../skills/freshness.js";

/** Shown under errors that mean a name doesn't exist: the moment someone hits a gap. */
export const REPORT_HINT = "Expected this to work? Tell us: chargebee feedback";

/**
 * The line to add under a "no such command / option / docs page" error, with
 * its trailing newline. An installed skill older than this CLI explains the
 * error better, so it wins; otherwise invite a report. Never throws.
 */
export function gapHint(): string {
  return staleSkillHint() || `${REPORT_HINT}\n`;
}
