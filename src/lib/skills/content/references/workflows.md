# Chargebee CLI — Workflows

Common workflows for interacting with Chargebee through the CLI.

## 1. First-Time Setup

Interactive:

```bash
chargebee auth add
chargebee auth status
```

Non-interactive:

```bash
chargebee auth add \
  --site acme-test \
  --api-key test_xxx

chargebee auth status
```

For CI or temporary environments, use environment variables instead:

```bash
export CHARGEBEE_SITE="acme-test"
export CHARGEBEE_API_KEY="test_xxx"

chargebee customer list
```

## 2. Multiple Sites

Create named profiles:

```bash
chargebee auth add \
  --profile test \
  --site acme-test \
  --api-key test_xxx

chargebee auth add \
  --profile prod \
  --site acme \
  --api-key live_xxx
```

Switch profiles:

```bash
chargebee auth switch prod
```

Use a profile for one invocation:

```bash
chargebee --use-profile test customer list
```

Check available profiles:

```bash
chargebee auth list
```

## 3. Discover an API Operation

Start with the resource:

```bash
chargebee docs customer
```

Then inspect the operation:

```bash
chargebee docs customer create
```

Use the returned parameter definitions to construct the command.

Do not guess parameter names or enum values.

## 4. Query a Resource

List:

```bash
chargebee customer list
```

Filter:

```bash
chargebee invoice list \
  -d "customer_id[is]=cust_123"
```

Retrieve:

```bash
chargebee subscription retrieve sub_123
```

Export to a file (start, wait and download in one command; safe in cron and CI):

```bash
chargebee export customers -d export_type=data --download-to customers.zip
```

The CLI waits up to 15 minutes. Large sites can take longer: if the wait times out or is interrupted, the export keeps running on Chargebee; finish it with the command the CLI prints:

```bash
chargebee export retrieve <export-id> --download-to customers.zip
```

## 5. Create or Modify a Resource

Before writing:

```bash
chargebee auth status
```

Make sure the connected site is a test site.

Then:

```bash
chargebee customer create \
  -d "first_name=Jane" \
  -d "last_name=Doe" \
  -d "email=jane@example.com"
```

Update:

```bash
chargebee customer update cust_123 \
  -d "email=new@example.com"
```

For important changes, retrieve the resource afterward to verify the result.

## 6. Product Catalog Differences

First check the connected site:

```bash
chargebee auth status
```

Typical PC1 resources:

```text
plan
addon
subscription create
```

Typical PC2 resources:

```text
item
item-price
item-family
subscription create-with-items
```

If an operation is blocked by the catalog gate, use the equivalent operation for the connected catalog. Do not bypass the gate.

## 7. Generate SDK Code

Discover the operation:

```bash
chargebee docs customer create
```

Generate code:

```bash
chargebee customer create \
  -d "first_name=Jane" \
  -d "email=jane@example.com" \
  --code-sample python
```

Generate another language:

```bash
chargebee customer create \
  -d "first_name=Jane" \
  -d "email=jane@example.com" \
  --code-sample nodejs
```

Use `--code-sample list` to see supported languages.

Use generated code as the source for production SDK examples rather than constructing SDK calls from memory.

## 8. Local Webhooks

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

## 9. AI Agent Setup

Install the Chargebee skill:

```bash
chargebee skills add --agent claude-code
chargebee skills add --agent cursor
chargebee skills add --agent universal
chargebee skills add --global --agent cursor --agent claude-code
```

Use `chargebee skills add --skill chargebee-cli` to select the skill explicitly.
`-s` is the short form, and the flag is repeatable. Omitting it installs `chargebee-cli` by default.

Check or refresh it:

```bash
# Show skills available to install (no installation)
chargebee skills add --list
# Check existing installations
chargebee skills list
chargebee skills update
chargebee skills update --global --agent cursor
chargebee skills remove --global --agent cursor
```

`add`, `update`, and `remove` prompt for scope unless `--project`, `--global`, or `--path` is specified. Use `--yes` to skip prompts. Without prompts, add/remove default to the project; update uses project installations when present, otherwise global installations. Removal requires confirmation or `--yes`. `list` shows project and global installations; `--global` limits any command to the user-wide scope; `--project` limits it to the current project. `--path` selects a project and conflicts with `--global`. Repeat `-a`/`--agent` to select multiple agents. Use `-s`/`--skill` across add/update/remove, or positional skill names with update/remove.

Inside a Git repository, the installed project skill is added to the repository's `.gitignore`.

If a project skill path resolves to a global installation, it is global only: project listing, update, and removal exclude it. The removal picker starts empty and groups agents sharing the same directory into one choice.

## 10. Common Recovery

| Situation | Action |
|---|---|
| Not configured | Run `chargebee auth add` or set both authentication environment variables. |
| Invalid API key | Verify the key belongs to the configured site. |
| Catalog mismatch | Check `chargebee auth status` and use the operation for that catalog. |
| Live-site write refused | Ask the user whether to change the live site; add `--allow-write` only after they confirm, otherwise use a test site. |
| Unknown command/resource | Run `chargebee resources` or `chargebee <resource> --help`. |
| Code sample unavailable | Use `chargebee docs <resource> <operation>` for the API reference and construct the request from the documented parameters. |
| Webhook listen blocked | Use a test site. |
| Event replay target refused | Replay only sends to this machine; use a `localhost` URL, or ask the user to use Resend on the event page. |
| CLI bug or rough edge | Send it right away with `chargebee feedback` ([feedback.md](feedback.md)). |
