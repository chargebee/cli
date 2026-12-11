# Chargebee CLI — Command Reference

The CLI is the source of truth. Use:

```bash
chargebee --help
chargebee resources
chargebee <command> --help
chargebee docs <resource> <operation>
```

## Documentation

- `chargebee docs` lists the documented resources; `chargebee docs <resource>` shows one resource and the names of its pages.
- Docs page names come from page titles (`apply-credits-for-an-invoice`), so they can differ from CLI operation names (`apply-credits`). `chargebee docs <resource> <operation>` accepts most CLI operation names; when it doesn't, the error lists the page names.
- Webhook events are pages under `events`: `chargebee docs events webhook/<event_type>` shows when one fires and a sample payload. `chargebee docs events event-types` lists every event type on one long page.
- A CLI operation is its SDK method name in kebab-case: `chargebee.subscriptionEntitlement.subscriptionEntitlementsForSubscription()` is `chargebee subscription-entitlement subscription-entitlements-for-subscription`. Going the other way, `--code-sample <language>` prints the exact SDK call for any operation. It sends no API request and needs no API key.
- Pages run up to about 30 KB. Fetch one page per command, so a tool that shortens long output cuts at most one page.
- Errors go to stderr and name the valid choices; keep stderr visible.

## Global Flags

| Flag | Description |
|---|---|
| `--json` | Structured results and errors; disables prompts. `listen` emits metadata as JSON Lines. |
| `--use-profile <name>` | Use a saved profile for API commands, `open`, and `listen`. |

## Setup

| Command | Description |
|---|---|
| `chargebee auth add` | Connect a site using an API key. |
| `chargebee auth list` | List saved profiles. |
| `chargebee auth status` | Show the active connection. |
| `chargebee auth switch [profile]` | Switch the active profile. |
| `chargebee auth rename <old> <new>` | Rename a saved profile without re-entering its API key. |
| `chargebee auth remove [name]` | Remove a saved profile. |
| `chargebee open [shortcut] [id]` | Open a Chargebee page. Without a shortcut, opens the dashboard. |
| `chargebee feedback [message\|-] [--email address]` | Send feedback about the CLI. With no message in a terminal it prompts; `-` reads it from stdin. The CLI version and configured site name are included; the API key is not. Agents: see [feedback.md](feedback.md). |

`chargebee whoami` is an alias for `chargebee auth status`.

## API Resources

Every API resource is a top-level command:

```bash
chargebee customer list
chargebee subscription retrieve sub_123
chargebee item list
```

`chargebee resources` lists the available resources. It is not a command namespace.

General form:

```bash
chargebee <resource> <operation> [id] [-d key=value ...]
```

Common operations include:

```text
list
create
retrieve <id>
update <id>
delete <id>
```

Use `chargebee docs <resource>` for the complete operation list.

### Request Parameters

```bash
-d key=value
```

`-d` / `--data` is repeatable and supports bracket notation:

```bash
-d "billing_address[city]=San Francisco"
```

For arrays of objects, put the field before the zero-based item index. Fields
with the same index belong to the same item:

```bash
chargebee subscription create-with-items cus_demo --code-sample curl \
  -d 'subscription_items[item_price_id][0]=basic-USD' \
  -d 'subscription_items[quantity][0]=1' \
  -d 'subscription_items[item_price_id][1]=day-pass-USD' \
  -d 'subscription_items[unit_price][1]=100'
```

List filters require an operator:

```bash
-d "id[is]=cust_123"
-d "status[in]=[\"active\",\"non_active\"]"
```

Pagination parameters such as `limit` and `offset` remain unqualified.

See the [list operations reference](https://apidocs.chargebee.com/docs/api/list-ops).

### JSON on stdin

`-` reads one JSON object and uses it as the request params. Use `-d` or `-`, not both.

```bash
echo '{
  "email": "ada@example.com",
  "net_term_days": 10,
  "billing_address": { "city": "San Francisco" },
  "subscription_items": [{ "item_price_id": "basic-USD", "quantity": 1 }]
}' | chargebee customer create -

echo '{"first_name":"Ada"}' | chargebee customer update cust_123 -

echo '{"id":{"is":"cbdemo_alex"}}' | chargebee customer list -
echo '{"status":{"in":["active","paused"]}}' | chargebee subscription list -
```

Bracket keys are accepted too: `{ "email[is]": "ada@example.com" }` encodes the same as `{ "email": { "is": "ada@example.com" } }`.

### Exports

`chargebee export <resource>` starts an export job on Chargebee and prints it once. `chargebee export retrieve <export-id>` checks its status. Both accept:

| Flag | Meaning |
|---|---|
| `--wait` | Poll until the export is `completed` or `failed` (up to 15 minutes), then print the final `{ export }`. |
| `--download-to <path>` | Implies `--wait`. Download the file and print `{ export, file: { path, bytes } }`, where `path` is the absolute path actually written. |
| `--force` | Overwrite an existing file. Needs `--download-to`. |

`--download-to` accepts:

- **A file path** whose directory exists. The extension comes from the finished export's `mime_type`: `zip` for the data exports (a zip of CSV files), and possibly `pdf` for the deprecated revenue reports. A name without an extension gets it added (`customers` → `customers.zip`). A different extension, such as `customers.csv`, is refused.
- **An existing directory**, with or without a trailing `/`. The file is saved inside it as `<operation>-<export-id>.<ext>`, e.g. `customers-<export-id>.zip`. A missing directory is an error; the CLI never creates directories.

```bash
chargebee export customers -d export_type=data --download-to customers.zip
chargebee export invoices -d "invoice[status][is]=paid" --download-to ./exports
chargebee export retrieve <export-id> --download-to customers.zip   # resume after a timeout
```

- The path, its directory, write access and an existing file are checked before the export starts. For data exports the extension is checked then too, so a bad path doesn't leave an export running. For `export retrieve`, `deferred-revenue` and `revenue-recognition` the file type is only known once the export finishes, so their extension is checked after completion. The export is still on Chargebee, and the error prints a retry command with the corrected name.
- An existing file is refused unless `--force` is given. The file is written with owner-only permissions, through a new temporary file that is renamed into place.
- Status checks start 10 s after the export and back off to one a minute. Waiting stops after 15 minutes. The export keeps running on Chargebee; resume with `export retrieve <export-id> --wait` or `--download-to`.
- Quote paths with spaces, but keep `~` outside the quotes (`~/"My Exports"`); the shell expands `~`, not the CLI.
- Progress goes to stderr in human mode only; `--json` still prints one value.
- Exit codes: failed export: exit 1, `export_failed`. Timeout: exit 1, `export_timeout`. Ctrl+C: exit 130, `export_interrupted`. Download problems: exit 1, `export_download_failed`, `file_exists` or `extension_mismatch`.
- Exports never need `--allow-write`, even on live sites. `--code-sample` ignores these flags.

## Code Samples

Generate SDK code instead of executing the API request:

```bash
chargebee customer create --code-sample python
chargebee customer create --code-sample go
```

Supported languages:

```text
curl
python
nodejs
go
java
php
ruby
dotnet
```

Use:

```bash
chargebee customer create --code-sample list
```

`--pc-version v1|v2` selects the catalog specification when the operation is allowed for the connected site.

## Safety

### Live Sites

Create, update, delete, and other write operations on live sites need confirmation.

A site is considered live unless:

- the site name ends in `-test`, or
- the API key starts with `test_`

On a live site:

- In a terminal, the CLI asks `Run "<command>" on LIVE site "<site>"?` (default No).
- `--allow-write` skips the prompt and runs the write. The older `-y` / `--yes` still works but is deprecated and prints a warning.
- Without a terminal, on a CI runner, in `--json` mode, or with a stdin JSON body, a write without `--allow-write` is refused with exit code `6` (`live_write_refused`). Declining the prompt also exits `6` (`live_write_declined`).

Reads and explicitly allowed non-mutating operations (estimates, exports, hosted-page URLs, PDF downloads) run on live sites without confirmation. Only pass `--allow-write` on a live site when the user has explicitly confirmed that write.

### Product Catalog

Catalog-exclusive operations are blocked locally when they do not match the connected site's Product Catalog.

- PC1 commonly uses `plan` and `addon`.
- PC2 commonly uses `item`, `item-price`, and `item-family`.
- Subscription creation differs between catalogs.

Check the connected catalog with:

```bash
chargebee auth status
```

`--code-sample` uses the same catalog gate, except `--code-sample list`.

`--pc-version` does not override a site/catalog mismatch.

## Development

| Command | Description |
|---|---|
| `chargebee docs [resource] [operation]` | Browse API documentation. See [Documentation](#documentation). |
| `chargebee listen --forward-to <url>` | Forward test-site webhooks to a local URL. The URL is required. |
| `chargebee listen --forward-to <url> --events <types>` | Forward only the listed event types (exact API v2 names, comma-separated, repeatable). |
| `chargebee listen --forward-to https://<local> --skip-verify` | Forward to a local HTTPS server without checking its certificate. Local targets only (`localhost`, `*.localhost`, `127.x.x.x`, `::1`); other hosts are refused. |
| `chargebee listen --forward-to <url> --basic-auth <user>` | Send the handler's Basic auth (asks for the password; or `CHARGEBEE_WEBHOOK_BASIC_AUTH=user:password`). Also on `event replay`. |
| `chargebee listen --forward-to <url> -H "Name: value"` | Add a header to each forwarded request (repeatable). Also on `event replay`. |
| `chargebee event replay <event-id> --forward-to <url>` | Send a past test-site event to a local handler (loopback and `*.localhost` URLs only; `--skip-verify` for local HTTPS). `--json` prints `event_id`, `event_type`, `url`, `status`, `duration_ms`. |
| `chargebee resources` | List callable API resources. |
| `chargebee skills add\|list\|update\|remove` | Manage installed agent skills. |
| `chargebee alias set\|remove\|show` | Manage the shell alias. |
| `chargebee update` | Update the CLI. |

## Environment Variables

For non-interactive authentication:

```bash
export CHARGEBEE_SITE="acme-test"
export CHARGEBEE_API_KEY="test_xxx"
```

Both variables must be provided together.

Environment variables take precedence over saved profiles.
