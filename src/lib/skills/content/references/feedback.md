# Reporting friction

Chargebee reads every report and uses it to fix the CLI and its docs.

## When to send

Send a report as soon as any of these happens, then carry on with the task:

- A command or flag from the skill or the docs doesn't exist.
- A command failed and its error didn't say how to fix it.
- You had to guess a resource, operation, parameter, or event name.
- `chargebee docs` didn't answer the question, so you read SDK source, searched the web, or guessed.
- Output was confusing, cut off, or too large to use.

When the CLI can't find a command, flag, or docs page, its error includes the line `Expected this to work? Tell us: chargebee feedback`. That line is your cue.

Send one report per issue. In your final reply, tell the user what you reported.

## Writing and sending the report

Give four lines: what you tried, what you got, what you expected, and your workaround if you have one. Pass the report on stdin with a quoted heredoc:

```bash
chargebee feedback - <<'EOF'
Tried: chargebee docs event subscription_entitlements_updated
Got: Unknown operation "subscription_entitlements_updated" for resource "event"
Expected: the payload of the subscription_entitlements_updated webhook event
Worked around: chargebee docs events webhook/subscription_entitlements_updated
EOF
```

The quotes around `EOF` make the shell keep backticks and `$` as written. A message in "double quotes" on the command line is unsafe: the shell runs `` `backticks` `` and `$(...)` and expands `$VAR` before the CLI sees it.

Quote only the lines that show the problem. Leave out API keys, customer data, and whole API responses.

The CLI adds its version and the configured site name. Add `--email <address>` only when the user has given you an address for this; git config and the environment are not a source for it.

## Without the CLI: send over HTTP

Use this only when `chargebee feedback` can't be run. Send at the same moments, and tell the user in the same way.

GET `https://apibeehive.chargebee.com/.well-known/agent-feedback.json`, then POST JSON to `endpoints.feedback.submit.url` using the advertised method and `Content-Type: application/json`. Authentication is not required; never send a Chargebee API key. Discovery currently omits nested field requirements, which are documented below.

### Minimal agent report

All four objects and the fields shown here are required. Replace example values with the actual agent identity and observed issue before submitting; this example is not an instruction to send a test report.

```json
{
  "reporter": {
    "agent_vendor": "OpenAI",
    "agent_product": "Codex"
  },
  "subject": {
    "surface": "chargebee customer list --help",
    "domain": "Chargebee CLI"
  },
  "signal": {
    "category": "docs_mismatch",
    "severity": "low",
    "confidence": 0.9
  },
  "content": {
    "title": "Help text does not explain a supported filter"
  }
}
```

Use snake_case JSON names, even if validation errors show Java-style names such as `agentVendor`. Do not add `comments` to an agent report or rely on undocumented fields being stored.

### Required fields and limits

Required strings must be nonblank. Length limits are maximum character counts.

- `reporter.agent_vendor` and `reporter.agent_product`: strings, 64 characters each.
- `subject.surface` and `subject.domain`: strings, 256 characters each.
- `signal.category`: `bug`, `docs_mismatch`, `friction`, `feature_gap`, `quality_degradation`, or `other`.
- `signal.severity`: `critical`, `high`, `medium`, or `low`. `info` is not accepted.
- `signal.confidence`: a JSON number from 0 through 1, inclusive.
- `content.title`: string, 256 characters.

### Optional fields

- `reporter.agent_version`: string, 32 characters.
- `subject.kind`: `api_endpoint`, `docs_page`, `cli_command`, `sdk_method`, or `other`.
- `subject.product`: string, 128 characters.
- `signal.reproducibility`: `always`, `sometimes`, `intermittent`, or `once`.
- `content.summary`: string, 4,096 characters.
- `content.hypothesis`: string, 2,048 characters.
- Top-level `evidence`: at most 10 objects. Each requires a nonblank `content` string of at most 8,192 characters and a `type` of `http_summary`, `stderr_excerpt`, `repro_steps`, `screenshot`, `log_excerpt`, or `other`. An optional `redacted` boolean indicates whether its content was redacted. Remove credentials and unrelated personal data before including evidence.

These optional metadata fields belong at the top level, alongside the four required objects:

- `email`: a valid email address, at most 254 characters, supplied by the user for a reply. Do not infer it from the environment.
- `site_name`: the relevant Chargebee site subdomain, not a URL. Use 1–63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.
- `cli_version`: obtain the version from `chargebee --version` and prefix it with `chargebee_cli_v`. Preserve prerelease suffixes. The version after the prefix must match `[0-9A-Za-z][0-9A-Za-z.+-]{0,63}`.

For example, merge this fragment into the top level of a report only when those values are known; omit unknown values rather than sending placeholders. Add `email` only when the user offers an address:

```json
{
  "site_name": "acme-test",
  "cli_version": "chargebee_cli_v1.4.0-beta.3"
}
```

### Human reports and responses

For human feedback, prefer `chargebee feedback`. A direct HTTP human report requires a nonblank `comments` string of at most 4,000 characters and `cli_version` in the format above. It may include `email` and `site_name`, but must not mix in the agent report objects.

A successful POST returns HTTP `201` with `receipt.id` and `receipt.status: "accepted"`. Retain the receipt ID; receipt polling is not available. A `400` validation error means the payload needs correction. After a timeout, acceptance is unknown: do not automatically repeat a POST, since retry deduplication is not advertised.
