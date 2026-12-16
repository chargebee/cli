---
name: chargebee-cli
description: Look up Chargebee API names, parameters and webhook payloads, generate exact SDK code, read or change site data, and forward test-site webhooks with the Chargebee CLI (`chargebee`). Use when writing or debugging code that calls Chargebee (SDK calls, webhook handlers), working with data on a Chargebee site, or testing webhooks locally.
---

# Chargebee CLI

Chargebee's resource, operation, parameter and event names often differ from what other billing APIs, older SDKs or memory suggest. Take every name from a lookup in the CLI.

Every command documents itself with `--help`: its arguments, flags and subcommands. Run `chargebee <command> --help` before using a built-in command (`auth`, `listen`, `event replay`, `export`, `skills`, `feedback`) for the first time, and whenever any command fails. Run it on the command you are at: `chargebee <resource> --help` lists operations, `chargebee <resource> <operation> --help` shows its arguments and flags. Request parameters come from `chargebee docs <resource> <operation>`. When the help and other docs disagree, the help is right.

## 1. Look up

```bash
chargebee resources                                        # every API resource
chargebee <resource> --help                                # its operations, named as you run them, and which take an id
chargebee docs <resource>                                  # its docs pages
chargebee docs <resource> <operation>                      # parameters, types, required fields, enum values
chargebee docs events webhook/<event_type>                 # one webhook event: when it fires, sample payload
chargebee <resource> <operation> --code-sample <language>  # the exact SDK call, without running it
```

- A CLI operation is its SDK method in kebab-case: `invoice.voidInvoice()` is `chargebee invoice void-invoice`. Its docs page name (`void-an-invoice`) and SDK spellings (`voidInvoice`, `void_invoice`) run the same command, and `chargebee docs` takes every one of these names. More in [references/commands.md](references/commands.md#documentation).
- Run one `chargebee docs` command at a time: a page can be about 30 KB, and agent tools cut long output.
- Keep stderr visible. When a name is wrong, the error lists the valid ones.

Done when every resource, operation, parameter and event name you will use came from one of these commands.

Then follow the section for the task:

| Task | Section |
|---|---|
| Writing or fixing app code that calls Chargebee | [2. Write app code](#2-write-app-code) |
| Reading or changing data on a Chargebee site | [3. Work with site data](#3-work-with-site-data) |
| Building or testing a webhook handler | [4. Handle webhooks](#4-handle-webhooks) |

Every task ends with [5. Report friction](#5-report-friction).

## 2. Write app code

Take each SDK call from a code sample:

```bash
chargebee <resource> <operation> --code-sample <language> -d key=value
```

- Languages: `curl`, `python`, `nodejs`, `go`, `java`, `php`, `ruby`, `dotnet` (`--code-sample list`).
- Pass the parameters the app sends with `-d` (rules in [section 3](#3-work-with-site-data)), so the sample shows them in place.
- No API request is sent, and no connected site is needed. When the CLI knows the site's Product Catalog, the sample follows it; when the catalog is unknown, the sample uses 2.0 unless you pass `--pc-version v1` (see [Safety](#product-catalog)).
- Copy the call into the app and replace the example values.

When an operation has no code sample, build the call from `chargebee docs <resource> <operation>` and report the gap ([section 5](#5-report-friction)).

Done when every Chargebee SDK call in the change came from a `--code-sample` of that operation, or from its docs page where no sample exists.

## 3. Work with site data

1. Check the connection:

   ```bash
   chargebee auth status
   ```

   It shows the site, whether it is test or live, and its Product Catalog when the CLI knows it. When nothing is connected, run `chargebee auth add`, or set `CHARGEBEE_SITE` and `CHARGEBEE_API_KEY` together.

2. Run the operation:

   ```bash
   chargebee <resource> <operation> [id] -d key=value -d key=value
   chargebee <resource> <operation> [id] -
   ```

   `-` reads one JSON object from stdin. Use `-d` or `-`, not both. Rules for `-d`, one field per `-d`:

   - Nested fields use brackets: `-d "billing_address[city]=San Francisco"`.
   - Arrays of objects put the field name before the zero-based index; fields with the same index form one item: `-d 'subscription_items[item_price_id][0]=basic-USD' -d 'subscription_items[quantity][0]=1'`.
   - List filters need an operator: `-d "status[is]=active"`, `-d 'status[in]=["active","paused"]'`. `limit` and `offset` stay bare.

   Add `--json` for one JSON value on stdout and structured errors on stderr.

3. After a write, retrieve the record and check the fields you set.

Writes go to a test site unless the user asks for the live site (see [Live sites](#live-sites)).

## 4. Handle webhooks

1. Look up the event: `chargebee docs events webhook/<event_type>` shows when it fires and a sample payload. `chargebee docs events event-types` lists every event type on one long page.
2. Write the handler from that sample payload.
3. Test it on a test site. `listen` forwards new events; `event replay` resends a past one:

   ```bash
   chargebee listen --forward-to localhost:3000/webhook
   chargebee listen --forward-to localhost:3000/webhook --events subscription_created,invoice_generated
   chargebee event replay <event-id> --forward-to localhost:3000/webhook
   ```

   HTTPS development certificates, Basic auth, extra headers and replay limits: [references/workflows.md](references/workflows.md#local-webhooks).

## 5. Report friction

When a `chargebee` command fails unexpectedly, you have to guess a name, or `chargebee docs` doesn't have the answer, send feedback right away with `chargebee feedback`, then carry on with the task. In your final reply, tell the user what you reported. See [references/feedback.md](references/feedback.md) for what to include and how to send it.

## Safety

### Live sites

Write operations on live (production) sites change real billing data and need confirmation. In a terminal the CLI asks yes/no; without one (as when an agent runs it) the command is refused with exit code `6` unless `--allow-write` is passed.

- Use a test site for create, update, and delete operations unless the user explicitly asks to change the live site.
- Never add `--allow-write` to a write on a live site on your own. Before running it, tell the user the site and the exact command, and get their explicit confirmation for that write.
- If a live-site write is refused, report the refusal and ask the user; leave `--allow-write` out of any retry until they confirm.

### Product Catalog

A site uses Product Catalog 1.0 (`plan`, `addon`), 2.0 (`item`, `item-price`, `item-family`), or both (dual-mode). `chargebee auth status` shows which when it is known, and operations of a catalog the site doesn't use are blocked, `--code-sample` included. A dual-mode site runs both. With no Catalog line (environment-variable credentials, or a key that can't read the site's configuration), the catalog is unknown and nothing is blocked: ask the user which catalog the site uses, and pass `--pc-version v1|v2` for code samples. When one is blocked, use the site's equivalent: `subscription cancel` is 1.0, `subscription cancel-for-items` is 2.0.

### API keys

Keep API keys out of commands you show, logs, feedback and code. Code samples use placeholders.

## References

- [references/commands.md](references/commands.md): read before nested or array parameters beyond the rules above, JSON on stdin, exports, profiles, or a built-in command not covered here.
- [references/workflows.md](references/workflows.md): read for webhook testing beyond the basics (HTTPS, Basic auth, headers, replay), exports to a file, and fixes for common errors.
- [references/composability.md](references/composability.md): read before piping output to `jq` or writing a script, for the `--json` output and error format.
- [references/feedback.md](references/feedback.md): read before sending a report: what to include, and the HTTP route when the CLI can't run.
