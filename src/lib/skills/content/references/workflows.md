# Chargebee CLI — Workflows

Workflows that need more than SKILL.md covers.

## Connect Without Prompts

```bash
chargebee auth add \
  --site acme-test \
  --api-key test_xxx

chargebee auth status
```

For CI or temporary environments, set both variables instead:

```bash
export CHARGEBEE_SITE="acme-test"
export CHARGEBEE_API_KEY="test_xxx"
```

## Multiple Sites

```bash
chargebee auth add --profile test --site acme-test --api-key test_xxx
chargebee auth add --profile prod --site acme --api-key live_xxx

chargebee auth list                            # saved profiles
chargebee auth switch prod                     # change the active profile
chargebee --use-profile test customer list     # one command on another profile
```

## Export to a File

Start, wait and download in one command:

```bash
chargebee export customers -d export_type=data --download-to customers.zip
```

A second run refuses the existing `customers.zip`. For cron and CI, download into a directory, which names each file after its export (`customers-<export-id>.zip`), or add `--force` to overwrite:

```bash
chargebee export customers -d export_type=data --download-to ./exports
```

The CLI waits up to 15 minutes. If the wait times out or is interrupted, the export keeps running on Chargebee; finish it with the command the CLI prints:

```bash
chargebee export retrieve <export-id> --download-to customers.zip
```

Flags, file names and exit codes: [commands.md](commands.md#exports).

## Local Webhooks

Forward test-site webhook events:

```bash
chargebee listen \
  --forward-to localhost:3000/webhook
```

`listen` is available only for test sites.

By default every event for the site is forwarded. To forward only some event types, pass exact API v2 event names to `--events` (comma-separated; the flag can be repeated):

```bash
chargebee listen \
  --forward-to localhost:3000/webhook \
  --events subscription_created,invoice_generated
```

Skipped events are counted when `listen` stops. An unrecognised name is still applied, with a warning; check its spelling. Legacy API v1-only event types such as `trial_end_reminder` are never delivered by `listen`; use their v2 names (for example `subscription_trial_end_reminder`).

For a local HTTPS app with a development certificate (the forward fails with "The CLI doesn't trust …'s certificate"), add `--skip-verify`:

```bash
chargebee listen \
  --forward-to https://app.localhost:8443/webhook \
  --skip-verify
```

`--skip-verify` works only for `localhost`, `*.localhost`, `127.x.x.x` or `::1` and only on the forwarded requests; any other host is refused. The standalone binary also trusts the OS certificate store, so a CA the OS already trusts needs neither flag; the npm build on Node doesn't. For other hosts, set `NODE_EXTRA_CA_CERTS` to the CA's PEM file. Never suggest `NODE_TLS_REJECT_UNAUTHORIZED=0`: it turns off checks for the Chargebee API too. Redirects from the handler are never followed.

If the handler checks the webhook's Basic auth and rejects forwards with 401 or 403, pass the credentials the handler expects. Chargebee webhooks carry no signature, so Basic auth is what handlers check:

```bash
chargebee listen \
  --forward-to localhost:3000/webhook \
  --basic-auth <username>
```

With only a username, the CLI asks for the password; without a terminal it fails instead, so in scripts, containers and agent sessions set `CHARGEBEE_WEBHOOK_BASIC_AUTH=<username>:<password>` (ask the user for it; never invent one). Other headers go in `-H "Name: value"` (repeatable); `-H "Authorization: …"` is for other schemes and can't be combined with `--basic-auth`. `-H` can't set `Host`, `Content-Length` or connection headers. Forwards send `User-Agent: ChargeBee`, as real deliveries do.

Replay a past event to the local handler, for example after fixing a handler that failed on it:

```bash
chargebee event list -d 'webhook_status[is]=failed' -d limit=5
chargebee event replay <event-id> --forward-to localhost:3000/webhook
```

`event replay` is available only for test sites and sends only to `localhost`, `*.localhost`, `127.0.0.1` or `::1`; there is no override. It takes `--skip-verify` for a local HTTPS handler, and `--basic-auth` and `-H` as `listen` does. It exits non-zero when the handler returns a non-2xx status (exit 1) or can't be reached (exit 7). The body is the event's current state, not the exact original delivery. To deliver to a deployed endpoint, the user must use Resend on the event page.

## Keep the Skill Current

`chargebee update` refreshes global skill copies that an older CLI installed; project copies stay as they are. To refresh, check or install by hand:

```bash
chargebee skills list
chargebee skills update
chargebee skills add --agent claude-code
```

Without a terminal there are no prompts: `add` installs into the current project, `update` uses project copies when there are any and global copies otherwise, and `remove` needs `--yes`. Pass `--global` or `--project` to choose the scope. Inside a Git repository, a project install is added to `.gitignore` unless `--no-gitignore` is given. `chargebee skills add --help` lists every agent.

## Common Recovery

| Situation | Action |
|---|---|
| Not configured | Run `chargebee auth add` or set both authentication environment variables. |
| Invalid API key | Verify the key belongs to the configured site. |
| Catalog mismatch | Check `chargebee auth status` and use the operation for that catalog. |
| Live-site write refused | Ask the user whether to change the live site; add `--allow-write` only after they confirm, otherwise use a test site. |
| Unknown command/resource | Run `chargebee resources`, then `chargebee <resource> --help` for the operation names; the error lists close names too. |
| Code sample unavailable | Build the call from `chargebee docs <resource> <operation>`, and report the missing sample with `chargebee feedback`. |
| Webhook listen blocked | Use a test site. |
| Event replay target refused | Replay only sends to this machine; use a `localhost` URL, or ask the user to use Resend on the event page. |
| CLI bug or rough edge | Send it right away with `chargebee feedback` ([feedback.md](feedback.md)). |
