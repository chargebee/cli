import type { Command } from "commander";

import { getClient, isLiveSite, resolveAuth } from "../lib/api/sdk.js";
import { handleSdkError } from "../lib/api/print.js";
import { assertResourceId } from "../lib/api/generated-command.js";
import { EXIT_CODES } from "../lib/exit-codes.js";
import { diagnostic, exitCommand, humanLog, jsonResult } from "../lib/output.js";
import { recordTelemetryError } from "../lib/telemetry/error.js";
import * as display from "../lib/tunnel/display.js";
import { checkSkipVerify } from "../lib/tunnel/forwarder.js";
import {
  BASIC_AUTH_OPTION,
  BASIC_AUTH_OPTION_HELP,
  collectHeaderOption,
  HEADER_OPTION,
  HEADER_OPTION_HELP,
  resolveHandlerHeaders,
} from "../lib/tunnel/handler-headers.js";
import {
  checkLoopbackResolution,
  describeHandlerStatus,
  ReplayErrorCode,
  resolveReplayTarget,
  sendReplay,
  type ReplayResponse,
} from "../lib/tunnel/replay.js";

const EXAMPLES = [
  "",
  "\u001b[1mEXAMPLES\u001b[0m",
  "  chargebee event replay ev_16BHbhF4s42tO2lK --forward-to http://localhost:3000/webhooks",
  "  chargebee event replay ev_16BHbhF4s42tO2lK -f https://app.localhost:8443/webhooks --skip-verify",
  "  chargebee event replay ev_16BHbhF4s42tO2lK -f 3000 --json",
  "  chargebee event replay ev_16BHbhF4s42tO2lK -f 3000 --basic-auth dev",
  "",
  "\u001b[1mNOTES\u001b[0m",
  "  Available on test sites only. Sends only to this machine (localhost, *.localhost,",
  "  127.0.0.1, ::1); to deliver to a deployed endpoint, use Resend on the event page.",
  "  The body is the event as `chargebee event retrieve` returns it now, so fields such as",
  "  webhook_status reflect its current state rather than the original delivery.",
  "",
].join("\n");

/**
 * `chargebee event replay <event-id> --forward-to <url>`.
 *
 * `event` is a generated command group, so this built-in subcommand is attached
 * to it after the generated commands are registered (generated files are never
 * edited by hand).
 */
export function registerEventReplayCommand(program: Command): void {
  // The generated `event` group always exists; codegen drift is checked in CI.
  const eventGroup = program.commands.find((cmd) => cmd.name() === "event")!;

  eventGroup
    .command("replay")
    .argument("<event-id>", "Unique identifier of the event to replay.")
    .description("Send a past event to a local webhook handler (test sites only)")
    .requiredOption(
      "-f, --forward-to <endpoint>",
      "Local endpoint to send the event to (localhost, *.localhost, 127.0.0.1 or ::1)",
    )
    .option("--skip-verify", "Don't check the certificate of a local HTTPS endpoint")
    .option(BASIC_AUTH_OPTION, BASIC_AUTH_OPTION_HELP)
    .option(HEADER_OPTION, HEADER_OPTION_HELP, collectHeaderOption)
    .addHelpText("after", EXAMPLES)
    .action(async (
      eventId: string,
      opts: { forwardTo: string; skipVerify?: boolean; basicAuth?: string; header?: string[] },
      command: Command,
    ) => {
      assertResourceId(eventId, command);

      const target = resolveReplayTarget(opts.forwardTo);
      if ("error" in target) {
        recordTelemetryError(target.code);
        diagnostic(target.error);
        exitCommand(EXIT_CODES.ERROR, target.code);
      }
      const url = target.url;
      const resolutionError = await checkLoopbackResolution(url);
      if (resolutionError) {
        recordTelemetryError(ReplayErrorCode.TARGET_REFUSED);
        diagnostic(resolutionError);
        exitCommand(EXIT_CODES.ERROR, ReplayErrorCode.TARGET_REFUSED);
      }
      if (opts.skipVerify) {
        // Replay targets are always local (checked above), so this only adds the notice.
        const skip = checkSkipVerify(url);
        diagnostic("error" in skip ? skip.error : "warning" in skip ? skip.warning : skip.notice);
      }

      let headers: Headers;
      try {
        headers = await resolveHandlerHeaders({
          headers: opts.header,
          basicAuth: opts.basicAuth,
          urlCredentials: target.credentials,
        });
      } catch (err) {
        recordTelemetryError(ReplayErrorCode.INVALID_HEADERS);
        diagnostic(err instanceof Error ? err.message : String(err));
        exitCommand(EXIT_CODES.ERROR, ReplayErrorCode.INVALID_HEADERS);
      }

      let site: string;
      let apiKey: string;
      try {
        ({ site, apiKey } = await resolveAuth());
      } catch (err) {
        handleSdkError(err);
      }
      if (isLiveSite(site, apiKey)) {
        recordTelemetryError(ReplayErrorCode.LIVE_SITE_REFUSED);
        diagnostic(
          `Refusing to replay on live site "${site}".\n\n` +
            `  Event replay is only available on test sites (name ending in "-test", or a test_ API key).`,
        );
        exitCommand(EXIT_CODES.ERROR, ReplayErrorCode.LIVE_SITE_REFUSED);
      }

      let event: Record<string, unknown>;
      try {
        const client = await getClient();
        ({ event } = await (client as any).event.retrieve(eventId));
      } catch (err) {
        handleSdkError(err);
      }

      const eventType = typeof event.event_type === "string" ? event.event_type : "";
      const label = display.sanitizeEventType(eventType) || "unknown type";
      const details = { event_id: eventId, event_type: eventType, url };
      humanLog(`Replaying ${eventId} (${label}) to ${url}`);

      let response: ReplayResponse;
      try {
        response = await sendReplay(url, event, { skipVerify: opts.skipVerify, headers });
      } catch (err) {
        recordTelemetryError(ReplayErrorCode.UNREACHABLE);
        diagnostic((err as Error).message);
        exitCommand(EXIT_CODES.NETWORK, ReplayErrorCode.UNREACHABLE, details);
      }

      const { status, durationMs, location } = response;
      const ok = status >= 200 && status < 300;
      humanLog(`${eventId}   ${label} → ${status} (${durationMs} ms)${ok ? "" : " (non-2xx)"}`);
      if (!ok) {
        recordTelemetryError(ReplayErrorCode.HANDLER_ERROR);
        diagnostic(describeHandlerStatus(url, status, location));
        exitCommand(EXIT_CODES.ERROR, ReplayErrorCode.HANDLER_ERROR, { ...details, status, duration_ms: durationMs });
      }
      jsonResult({ ...details, status, duration_ms: durationMs });
    });
}
