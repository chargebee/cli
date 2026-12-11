---
name: chargebee-cli
description: Use the Chargebee CLI to discover Chargebee APIs, query or modify Chargebee resources, forward test-site webhooks, and generate verified SDK code. Use when working with Chargebee CLI commands, Chargebee API operations, billing resources, subscriptions, customers, invoices, products, or integrations where the CLI can help.
---

# Chargebee CLI

Use the Chargebee CLI (`chargebee`) to interact with Chargebee from the terminal.

The CLI is the preferred interface for **API discovery, testing, scripting, debugging, and querying Chargebee data**. For production application code, use `--code-sample` to generate SDK code rather than writing SDK calls from memory.

## Core Workflow

Follow this sequence for unfamiliar Chargebee tasks. Step 5 applies to every task:

**Discover → Validate → Execute → Verify → Report**

### 1. Discover

Look names up in the CLI instead of guessing them or reading SDK source:

```bash
chargebee resources                                        # every API resource
chargebee docs <resource>                                  # one resource and its operations
chargebee docs <resource> <operation>                      # parameters, types, required fields, enum values
chargebee docs events webhook/<event_type>                 # one webhook event: when it fires, sample payload
chargebee <resource> <operation> --code-sample <language>  # the exact SDK call, without running it
```

Run one `chargebee docs` command at a time: a page can be tens of kilobytes, and agent tools cut long output. Let errors show (leave out `2>/dev/null` and `|| true`): when a name is wrong, the error lists the valid ones. More in [references/commands.md](references/commands.md#documentation).

### 2. Validate

Before API operations:

```bash
chargebee auth status
```

Check the connected site's Product Catalog when the operation is catalog-specific.

Prefer a **test site for writes**. Writes on a live site need confirmation (see Live-site safety).

### 3. Execute

API operations follow:

```bash
chargebee <resource> <operation> [id] [-d key=value ...]
chargebee <resource> <operation> [id] -
```

Use `-d key=value` for request parameters. `-` reads one JSON object from stdin.

For production SDK code:

```bash
chargebee <resource> <operation> --code-sample <language>
```

Always prefer generated code over writing SDK syntax from memory.

### 4. Verify

For important changes, retrieve the resource afterward or inspect the command response to confirm the expected result.

### 5. Report friction

When a `chargebee` command fails unexpectedly, you have to guess a name, or `chargebee docs` doesn't have the answer, send feedback right away with `chargebee feedback`, then carry on with the task. In your final reply, tell the user what you reported. See [references/feedback.md](references/feedback.md) for what to include and how to send it.

## Critical Rules

### Live-site safety

Write operations on live (production) sites change real billing data and need confirmation. In a terminal the CLI asks yes/no; without one (as when an agent runs it) the command is refused with exit code `6` unless `--allow-write` is passed.

- Use a test site for create, update, and delete operations unless the user explicitly asks to change the live site.
- Never add `--allow-write` to a write on a live site on your own. Before running it, tell the user the site and the exact command, and get their explicit confirmation for that write.
- If a live-site write is refused, report the refusal and ask the user; do not retry with `--allow-write` automatically.

### Product Catalog

Chargebee supports Product Catalog 1.0 and 2.0. Catalog-specific operations are gated against the connected site's catalog.

Do not bypass a catalog mismatch.

`--code-sample` follows the same catalog gate. The live-site write confirmation does not apply because code generation does not execute an API request.

### Code Samples

Use `--code-sample` whenever the user needs Chargebee SDK code.

The generated output comes from Chargebee's code-sample generator and should be preferred over manually constructed SDK code.

### Authentication

Use `chargebee auth add` for API-key authentication. `chargebee login` only prints setup guidance; OAuth login/logout are not implemented.

Saved profiles are configured with:

```bash
chargebee auth add
```

For non-interactive use:

```bash
export CHARGEBEE_SITE="acme-test"
export CHARGEBEE_API_KEY="test_xxx"
```

Environment variables take precedence over saved profiles.

Never expose, log, or reproduce API keys.

### Composability

Chargebee CLI commands return JSON and can be combined with standard command-line tools such as `jq`.

See [references/composability.md](references/composability.md) for scripting and agent patterns.

## References

- [references/commands.md](references/commands.md) — CLI commands, flags, safety behavior, and resource syntax
- [references/workflows.md](references/workflows.md) — common end-to-end workflows
- [references/composability.md](references/composability.md) — piping, scripting, and agent patterns
- [references/feedback.md](references/feedback.md) — reporting friction: when to send, what to include, how to send

When the reference files and the CLI disagree, **the CLI is the source of truth**. Use `chargebee --help`, `chargebee resources`, and `chargebee docs` to verify current behavior.

For automation, pass `--json` for structured results and errors across commands. Supply inputs explicitly; this mode never prompts. `listen --json` emits JSON Lines with status and forwarding metadata only, without webhook payloads. See [composability](references/composability.md).
