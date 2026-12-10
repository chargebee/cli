# Chargebee CLI

Build and test your Chargebee integration from the terminal.

With the Chargebee CLI, you can:

- Work with Chargebee API resources such as customers, subscriptions, invoices, items, and more.
- Stream webhook events directly to your local application.
- Generate runnable SDK code from API commands using `--code-sample`.

## Installation

The Chargebee CLI is available for macOS, Linux, and Windows.

**macOS / Linux**

```bash
curl -fsSL https://raw.githubusercontent.com/chargebee/cli/main/install.sh | bash
```

On musl-based Linux distributions, install the `libstdc++` and `libgcc` runtime libraries with your package manager first. On Alpine, run `apk add --no-cache libstdc++ libgcc`. The installer selects the musl build automatically; glibc-based distributions use the standard Linux build.

The installer can also add the Chargebee skill for detected coding agents, a `cb` shortcut, and [Tab completion](#tab-completion). To choose agents manually, decline the skill prompt and run:

```bash
chargebee skills add --global --agent cursor
```

Repeat `--agent` for each agent.

**Windows** (PowerShell)

```powershell
irm https://raw.githubusercontent.com/chargebee/cli/main/install.ps1 | iex
```

**npm** (requires Node.js 22+)

```bash
npm install -g @chargebee/cli
```

Verify the installation:

```bash
chargebee --version
```

Upgrade to the latest version:

```bash
chargebee update
```

Prebuilt binaries are available on the [Releases](https://github.com/chargebee/cli/releases) page.

## Tab completion

Press Tab to complete commands, operations, options, `-d` parameter names and values, and saved profile names in bash, zsh, fish, and PowerShell. The `cb` shortcut completes too.

```bash
chargebee completion install   # turn it on for your shell
chargebee completion remove    # turn it off
```

The installers and `chargebee auth add` offer to turn it on. `completion install` writes the script to `~/.chargebee/cli/completion/` (fish: `~/.config/fish/completions/`) and adds one line, marked `# chargebee-cli completion`, to your shell's startup file: `~/.zshrc`, `~/.bashrc` (or `~/.bash_profile` on macOS), or your PowerShell profile. It follows `ZDOTDIR` and `XDG_CONFIG_HOME` when you set them, and edits a symlinked startup file through its link. Fish needs no line. Open a new terminal, or `source` that file, to start using it. In zsh, the line also turns on zsh's completion system (`compinit`) if nothing else has.

Each Tab asks the installed CLI, so completions always match your version. `chargebee update`, the installers, and `npm install -g` also refresh the installed script.

To load the script yourself instead, print it with `chargebee completion <bash|zsh|fish|powershell>`.

## Configuration

Connect the CLI to your Chargebee site:

```bash
chargebee auth add
```

The CLI prompts for your site name and API key, verifies them, and saves the profile locally.

API keys are stored in macOS Keychain, Linux Secret Service, or Windows Credential Manager when available. Otherwise, they are saved in the local profile file. `auth add` reports the storage used.

You can also pass credentials directly:

```bash
chargebee auth add --site acme-test --api-key test_xxxxxxxxxxxx
```

Or use environment variables:

```bash
export CHARGEBEE_SITE=acme-test
export CHARGEBEE_API_KEY=test_xxxxxxxxxxxx
```

Create API keys from **Settings → Configure Chargebee → API Keys** in the Chargebee Dashboard.

> Write operations on live sites ask for confirmation before they run. In scripts, CI, or `--json` mode, add `--allow-write` to confirm; without it the command exits with code `6`. Use a test site when building or testing integrations.

## Quick Example

Create a customer:

```bash
chargebee customer create \
  -d email=ada@example.com \
  -d first_name=Ada \
  -d last_name=Lovelace \
  -d auto_collection=off
```

Pass request parameters as JSON on stdin with `-`:

```bash
echo '{"email":"ada@example.com","first_name":"Ada","billing_address":{"city":"San Francisco"}}' \
  | chargebee customer create -

echo '{"id":{"is":"cbdemo_alex"}}' | chargebee customer list -
echo '{"status":{"in":["active","paused"]}}' | chargebee subscription list -
```

Retrieve the customer:

```bash
chargebee customer retrieve <customer-id>
```

API responses are JSON, so standard tools work as expected:

```bash
chargebee customer list | jq '.list[].customer.email'
```

## JSON output

API commands print readable JSON by default. Use `--json` when you need compact output for scripts:

```bash
chargebee customer list --json | jq '.list[].customer.id'
chargebee auth status --json
```

In JSON mode, successful commands write JSON to stdout. Failures write a JSON error to stderr.

## Commands

| Command | Description |
|---|---|
| `auth` | Add API-key credentials and manage saved profiles. |
| `whoami` | Show the active site and configuration. |
| `resources` | List available API resources. |
| `<resource> <operation>` | Call a Chargebee API. |
| `docs` | Browse API documentation from the terminal. |
| `listen` | Forward webhook events to a local URL. |
| `skills` | Install the Chargebee skill for supported AI coding agents. |
| `open` | Open Chargebee Dashboard pages. |
| `feedback` | Share feedback about the CLI. |
| `alias` | Configure a shell alias for `chargebee`. |
| `completion` | Set up Tab completion for your shell. |
| `update` | Update the CLI. |
| `telemetry` | Manage CLI telemetry. |

Explore commands with:

```bash
chargebee --help
chargebee <resource> --help
chargebee <resource> <operation> --help
```

For API parameters and operations:

```bash
chargebee docs <resource> <operation>
```

## Exports

Start an export, wait for it and download the file in one command:

```bash
chargebee export customers -d export_type=data --download-to customers.zip
chargebee export customers --download-to ./exports   # saved as ./exports/customers-<export-id>.zip
```

`--download-to` takes a file path or an existing directory. A name without an extension gets the export's own extension (`.zip` for data exports), and `--force` overwrites an existing file. `--wait` waits without downloading. Waiting stops after 15 minutes, but the export keeps running; resume with `chargebee export retrieve <export-id> --download-to customers.zip`.

## Generate SDK Code

Use `--code-sample <language>` to generate runnable SDK code instead of making the API request:

```bash
chargebee customer create \
  -d email=ada@example.com \
  --code-sample python
```

Supported languages include `curl`, `python`, `nodejs`, `go`, `java`, `php`, `ruby`, and `dotnet`.

To see all supported languages:

```bash
chargebee customer create --code-sample list
```

## Webhook Forwarding

Listen for webhook events and forward them to your local application:

```bash
chargebee listen --forward-to http://localhost:3000/webhooks
```

Use `--json` for machine-readable listener output:

```bash
chargebee listen --forward-to http://localhost:3000/webhooks --json
```

Forward only desired event types with `--events`. List exact API v2 event names, separated by commas; the flag can be repeated:

```bash
chargebee listen --forward-to http://localhost:3000/webhooks --events subscription_created,invoice_generated
```

Other events are skipped, and the count is reported when you stop. A name the CLI doesn't recognise is still applied, with a warning.

Press `Ctrl+C` to stop listening.

For a local HTTPS app with a development certificate, add `--skip-verify`. It works only for `localhost`, `*.localhost`, `127.x.x.x` and `::1`:

```bash
chargebee listen --forward-to https://app.localhost:8443/webhooks --skip-verify
```

The standalone binary also trusts your operating system's certificate store, so a local CA you've already trusted (for example with `mkcert -install`) works without `--skip-verify`.

If your handler checks the webhook's Basic auth (the username and password set on the endpoint in Chargebee), give the CLI the same credentials. With only a username, the CLI asks for the password:

```bash
chargebee listen --forward-to http://localhost:3000/webhooks --basic-auth dev
```

For scripts and containers, set `CHARGEBEE_WEBHOOK_BASIC_AUTH=username:password` instead.

To add any other header, use `-H` (repeatable):

```bash
chargebee listen --forward-to http://localhost:3000/webhooks -H "X-Tenant: acme"
```

Forwards send `User-Agent: ChargeBee`, as Chargebee's deliveries do; `-H` can replace it.

To send a past event (for example, one your handler failed on) to your local handler again:

```bash
chargebee event replay event-id --forward-to http://localhost:3000/webhooks
```

Replay takes the same `--basic-auth`, `-H` and `--skip-verify` options. It works on test sites only and sends only to this machine (`localhost`, `*.localhost`, `127.0.0.1`, `::1`). It sends the event as `chargebee event retrieve` returns it now, so fields such as `webhook_status` show its current state. To deliver an event to a deployed endpoint, use **Resend** on the event page in Chargebee.

## Use with AI Agents

Install Chargebee skills for your coding agent:

```bash
chargebee skills add --list
chargebee skills add --agent claude-code
```

Use `--global` for user-wide installation. See `chargebee skills --help` and `chargebee skills add --help` for options.

## Uninstall

Remove the CLI using the same installation method you used. If you turned them on, remove Tab completion and the `cb` shortcut first:

```bash
chargebee completion remove
chargebee alias remove
```

**npm**

```bash
npm uninstall -g @chargebee/cli
```

**macOS / Linux installer**

```bash
rm "$(command -v chargebee)"
```

**Windows**

```powershell
Remove-Item (Get-Command chargebee).Source
```

Remove CLI configuration and local state:

```bash
rm -rf ~/.chargebee/cli
```

## Telemetry

The Chargebee CLI collects limited usage telemetry to improve the CLI. Opt out with:

```bash
chargebee telemetry disable
```

See [TELEMETRY.md](TELEMETRY.md) for details.

## Documentation

- [Chargebee API Documentation](https://apidocs.chargebee.com/)
- [Chargebee Documentation](https://www.chargebee.com/docs/)
- [Releases](https://github.com/chargebee/cli/releases)

Browse API documentation from the CLI:

```bash
chargebee docs
```

## Feedback

Found a bug or have a feature request? Run `chargebee feedback` with no message and type it at the prompt (one line; Enter sends):

```bash
chargebee feedback
```

For multi-line output such as an error and its details, put it in a file or pipe it in. You can also pass a short message in single quotes:

```bash
chargebee feedback - < note.txt
chargebee feedback 'list filters are hard to find' --email you@example.com
```

Avoid `"double quotes"` around a message that contains `` `backticks` ``, `$(...)` or `$VAR`: your shell runs or expands them before the CLI sees the text.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for details on contributing to the Chargebee CLI.

## License

[MIT](LICENSE)
