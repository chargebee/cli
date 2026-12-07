import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";

import type { Command } from "commander";

import {
  detectCatalog,
  isLiveSite,
  resolveApiHost,
  resolveAuth,
  resolveCatalogVersion,
  resolveRegion,
  resolveSchemaType,
} from "../lib/api/sdk.js";
import { exitCommand, finishOutput, diagnostic, exitAfterOutput, isJsonMode } from "../lib/output.js";
import type { Region } from "../lib/config/region.js";
import { appsyncEndpoints, appsyncUnavailableMessage } from "../lib/config/urls.js";
import { isDualModeSite } from "../lib/tunnel/dual-mode.js";
import { AppSyncErrorCode, listenUserMessage } from "../lib/tunnel/appsync-errors.js";
import * as display from "../lib/tunnel/display.js";
import { EventTypeFilter, parseEventTypes, unknownEventTypesWarning } from "../lib/tunnel/event-filter.js";
import { checkSkipVerify, resolveForwardTarget } from "../lib/tunnel/forwarder.js";
import {
  BASIC_AUTH_OPTION,
  BASIC_AUTH_OPTION_HELP,
  collectHeaderOption,
  HEADER_OPTION,
  HEADER_OPTION_HELP,
  resolveHandlerHeaders,
} from "../lib/tunnel/handler-headers.js";
import {
  classifyNonSdkError,
  recordTelemetryError,
} from "../lib/telemetry/error.js";
import { setCommandGroup } from "./help.js";

const DEFAULT_SHUTDOWN_DEADLINE_MS = 3000;
let shutdownDeadlineMs = DEFAULT_SHUTDOWN_DEADLINE_MS;

type ExitFn = (code: number) => void;
function defaultExit(code: number): void {
  if (isJsonMode()) { exitAfterOutput(code); return; }
  exitCommand(code);
}
let exitFn: ExitFn = defaultExit;

/** TEST-ONLY: replace the exit call used by graceful-shutdown signal handling (pass null to restore). */
export function __setExitForTest(fn: ExitFn | null): void {
  exitFn = fn ?? defaultExit;
}

/** TEST-ONLY: shorten the graceful-shutdown deadline (pass null to restore). */
export function __setShutdownDeadlineForTest(ms: number | null): void {
  shutdownDeadlineMs = ms ?? DEFAULT_SHUTDOWN_DEADLINE_MS;
}

/** Call `exitFn`. Real `process.exit` never returns; a test double that returns or throws must not break the signal/timer callback this runs in. */
function forceExit(code: number): void {
  try {
    diagnostic(code === 130 ? "Listener shutdown interrupted." : "Listener shutdown timed out.");
    finishOutput(code, "shutdown_failed");
    exitFn(code);
  } catch {
    // ignore — see above
  }
}

/** Commander collector: `--events` may be given more than once. */
function collectEvents(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

export function registerListenCommand(program: Command): void {
  const listen = program
    .command("listen")
    .description("Forward webhook events on your local machine")
    .requiredOption(
      "-f, --forward-to <endpoint>",
      "Local endpoint to forward webhook events to",
    )
    .option(
      "--events <types>",
      "Forward only these event types (comma-separated API v2 names, e.g. subscription_created,invoice_generated)",
      collectEvents,
    )
    .option(
      "--skip-verify",
      "Don't check the certificate of a local HTTPS endpoint (localhost, *.localhost, 127.x.x.x, ::1)",
    )
    .option(BASIC_AUTH_OPTION, BASIC_AUTH_OPTION_HELP)
    .option(HEADER_OPTION, HEADER_OPTION_HELP, collectHeaderOption)
    .action(
      async (opts: {
        forwardTo: string;
        events?: string[];
        skipVerify?: boolean;
        basicAuth?: string;
        header?: string[];
      }) => {
        const target = resolveForwardTarget(opts.forwardTo);
        if ("error" in target) {
          recordTelemetryError("listen_invalid_forward_to");
          display.error(target.error);
          exitCommand(1);
        }
        if (target.warning) {
          display.warn(target.warning);
        }
        if (opts.skipVerify) {
          const skip = checkSkipVerify(target.url);
          if ("error" in skip) {
            recordTelemetryError("listen_skip_verify_not_local");
            display.error(skip.error);
            exitCommand(1);
          }
          display.warn("warning" in skip ? skip.warning : skip.notice);
        }

        let eventFilter: EventTypeFilter | undefined;
        if (opts.events) {
          const parsed = parseEventTypes(opts.events);
          if ("error" in parsed) {
            recordTelemetryError("listen_invalid_events");
            display.error(parsed.error);
            exitCommand(1);
          }
          if (parsed.unknown.length > 0) {
            display.warn(unknownEventTypesWarning(parsed.unknown));
          }
          eventFilter = new EventTypeFilter(parsed.eventTypes);
        }

        let handlerHeaders: Headers;
        try {
          handlerHeaders = await resolveHandlerHeaders({
            headers: opts.header,
            basicAuth: opts.basicAuth,
            urlCredentials: target.credentials,
          });
        } catch (err) {
          recordTelemetryError("listen_invalid_headers");
          display.error(err instanceof Error ? err.message : String(err));
          exitCommand(1);
        }

        let site: string;
        let apiKey: string;
        try {
          ({ site, apiKey } = await resolveAuth());
        } catch (err) {
          recordTelemetryError(classifyNonSdkError(err));
          display.error(err instanceof Error ? err.message : String(err));
          exitCommand(1);
        }

        if (isLiveSite(site, apiKey)) {
          recordTelemetryError("listen_live_blocked");
          display.error(
            `Refusing to listen on live site "${site}".\n\n` +
              `  Webhook tunneling is only available on test sites (name ending in "-test", or a test_ API key).`,
          );
          exitCommand(1);
        }

        const host = await resolveApiHost();

        // Each region has its own tunnel endpoint; pick it from the profile
        // or CHARGEBEE_REGION before connecting.
        let region: Region;
        try {
          region = await resolveRegion();
        } catch (err) {
          recordTelemetryError("listen_invalid_region");
          display.error(err instanceof Error ? err.message : String(err));
          exitCommand(1);
        }

        const endpoints = appsyncEndpoints(host, region);
        if (!endpoints) {
          recordTelemetryError("listen_unavailable");
          display.error(appsyncUnavailableMessage(host, region));
          exitCommand(1);
        }

        // Loaded only when listen runs, so the CLI starts even on a runtime
        // without a WebSocket global. Checked before any API call.
        const { resolveWebSocketCtor, runAppSync, WEBSOCKET_UNAVAILABLE_MESSAGE } =
          await import("../lib/tunnel/appsync.js");
        if (!resolveWebSocketCtor()) {
          recordTelemetryError("cli_error");
          display.error(WEBSOCKET_UNAVAILABLE_MESSAGE);
          exitCommand(1);
        }

        display.startProgress();
        let pcv = await resolveCatalogVersion();
        let schema = await resolveSchemaType();
        if (!pcv || !schema) {
          try {
            const catalog = await detectCatalog(site, apiKey);
            pcv = pcv ?? catalog.productCatalogVersion;
            schema = schema ?? catalog.responseSchemaType;
          } catch (err) {
            recordTelemetryError(classifyNonSdkError(err));
            display.error(err instanceof Error ? err.message : String(err));
            exitCommand(1);
          }
        }

        const sessionId = randomUUID();

        const isDualMode = isDualModeSite(pcv, schema);

        const forwardTo = target.url;

        const ac = new AbortController();

        let shuttingDown = false;
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

        // First signal: publish `disable` and close gracefully, but force an exit
        // after shutdownDeadlineMs so an unreachable peer can't hang the process.
        // A second signal during that window means "stop waiting" — exit now.
        const onShutdownSignal = AsyncResource.bind((signal?: NodeJS.Signals) => {
          // Only Ctrl+C echoes `^C`; SIGTERM and SIGHUP (terminal gone) print nothing extra.
          if (signal === "SIGINT") display.interrupted();
          if (shuttingDown) {
            if (deadlineTimer) clearTimeout(deadlineTimer);
            forceExit(130);
            return;
          }
          shuttingDown = true;
          display.stopProgress();
          ac.abort();
          deadlineTimer = setTimeout(() => forceExit(1), shutdownDeadlineMs);
          deadlineTimer.unref?.();
        });

        process.on("SIGINT", onShutdownSignal);
        process.on("SIGTERM", onShutdownSignal);
        // SIGHUP doesn't exist on Windows; only SIGINT is guaranteed there.
        if (process.platform !== "win32") {
          process.on("SIGHUP", onShutdownSignal);
        }

        const outcome = await runAppSync({
          httpDomain: endpoints.httpDomain,
          realtimeDomain: endpoints.realtimeDomain,
          site,
          apiKey,
          forwardTo,
          sessionId,
          responseSchemaType: schema,
          isDualMode,
          eventFilter,
          skipVerify: opts.skipVerify,
          handlerHeaders,
          signal: ac.signal,
        });

        if (deadlineTimer) clearTimeout(deadlineTimer);
        process.removeListener("SIGINT", onShutdownSignal);
        process.removeListener("SIGTERM", onShutdownSignal);
        if (process.platform !== "win32") {
          process.removeListener("SIGHUP", onShutdownSignal);
        }

        if (outcome.kind === "permanent") {
          recordTelemetryError(
            outcome.code === AppSyncErrorCode.APPSYNC_UNAUTHORIZED
              ? "listen_unauthorized"
              : "listen_tunnel_error",
          );
          const message = listenUserMessage(outcome.code, outcome.detail);
          display.error(message || outcome.reason);
          exitCommand(1, "listen_failed");
        }
        display.stopped(eventFilter?.skipped);
      },
    );

  setCommandGroup(listen, "core");
}
