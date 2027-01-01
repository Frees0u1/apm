# MCP server inventory and authorization

`apm-flow mcp list` inspects every MCP server configured across the APM repositories on your machine (`apm-flow repos`). It prints one de-duplicated summary showing each server, the providers exposing it, the repositories using it, and its authorization state.

`apm-flow mcp list` never authorizes servers, never modifies provider configs, and never prints secrets or tokens. By default it runs live provider probes (`claude mcp list`, `codex mcp list --json`, `gcloud`). Because `claude mcp list` connects to configured servers and may start project-scope stdio servers from `.mcp.json`, pass `--no-probe` to inspect config files only. For batch login, see [Batch authorization](#batch-authorization).

## Usage

```sh
apm-flow mcp list
apm-flow mcp list --json
apm-flow mcp list --provider claude
apm-flow mcp list --repo owner/repo
apm-flow mcp list --repo /path/to/checkout
apm-flow mcp list --scan ~/src --no-probe
```

### Flags

| Flag | Meaning |
|---|---|
| `--json` | Emit the stable JSON schema ([spec](../workflow/spec/mcp.md#json-schema---json)). |
| `--provider <name>` | Filter to one or more providers (`claude`, `codex`, `codebuddy`, `agy`). Repeatable or comma-separated. |
| `--repo <slug\|path>` | Filter to one repository by slug or local checkout path. |
| `--scan <dir>` | Also scan `<dir>` for APM repositories (same as `apm-flow repos --scan`). Repeatable. |
| `--no-probe` | Skip live CLI probes (`claude mcp list`, `codex mcp list --json`, `gcloud`) and classify from config files and environment variables only. |

## Where each provider stores MCP servers

| Provider | User scope | Local scope (per repo) | Project scope (per repo) |
|---|---|---|---|
| **claude** | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`), `mcpServers` | Same file, `projects["<repo>"].mcpServers` | `<repo>/.mcp.json` |
| **codex** | `~/.codex/config.toml` (`$CODEX_HOME/config.toml`), `[mcp_servers.<name>]` | — | `<repo>/.codex/config.toml` |
| **codebuddy** | First existing of `~/.codebuddy/.mcp.json`, `~/.codebuddy/mcp.json`, `~/.codebuddy.json` (JSONC) | Same file, `projects["<repo>"].mcpServers` | First existing of `<repo>/.mcp.json`, `<repo>/mcp.json` (JSONC) |
| **agy** | `~/.gemini/config/mcp_config.json`, `mcpServers` | — | `<repo>/.agents/mcp_config.json` |

Shared servers (for example, the same remote URL across multiple repositories or across `claude`, `codex`, and `codebuddy`) appear once in the summary with every provider and repository listed. Repositories with no MCP servers and malformed config files are reported separately without failing the command.

## Authorization states

| State | Meaning |
|---|---|
| `none` | Stdio server (`command`/`args`) — no login needed. |
| `valid` | Provider probe confirms valid credentials (`claude mcp list` reports Connected, `codex mcp list --json` reports authenticated, or `gcloud` confirms Google ADC for `agy`). |
| `missing` | Login or credential is missing (unset env var in `headers` / `http_headers` / `bearer_token_env_var` / `env_http_headers`, empty authorization header, `claude mcp list` reports `! Needs authentication`, `codex mcp list --json` reports missing auth, or missing Google ADC file when probing is enabled). |
| `expired` | Provider probe reports expired credentials (`token expired` / `invalid_grant`). |
| `unknown` | Live auth state cannot be read without an agent or live connection (CodeBuddy in-session OAuth, Codex OAuth token in Keychain/credential store, `agy` non-Google remote servers, static headers whose env vars are set, or `--no-probe`). |

When multiple providers expose the same server with different states, a per-provider breakdown appears beneath the row. The summary column rolls up to the most actionable state (`expired` > `missing` > `unknown` > `valid` > `none`).

## Batch authorization

`apm-flow mcp auth [--expired-only] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe] [--dry-run]` uses the same inventory and runs each provider's login for every OAuth or ADC server that needs one.

```sh
apm-flow mcp auth --dry-run          # show what would be authorized, change nothing
apm-flow mcp auth                    # authorize everything that is not valid
apm-flow mcp auth --expired-only     # only servers reported missing or expired
apm-flow mcp auth --provider claude
```

| Provider | Login command |
|---|---|
| `claude` | `claude mcp login <server>` |
| `codex` | `codex mcp login <server>` |
| `agy` (`google_credentials`) | `gcloud auth application-default login` |
| `codebuddy`, `agy` non-Google OAuth | None: listed as "left to do by hand" (click Connect in CodeBuddy; authorize through `claude` or `codex` and use a static header for `agy`). |

Behavior:

- A per-user token authorizes a shared server once per provider across all repositories using it; one `gcloud` login covers every `agy` Google-credential server. The summary lists which repositories each login covers.
- By default, every OAuth/ADC server that is not `valid` is targeted, including `unknown`. `--expired-only` limits the run to `missing` and `expired`. Env/API-key servers and stdio servers are skipped.
- The command prints planned logins, then what succeeded, failed, was left to do by hand, and was skipped (with reasons). Provider logins run attached to your terminal; `apm-flow` never reads, stores, or prints tokens.
- A failed or unsupported login does not stop the batch. Exit code is `1` if anything failed or needs manual login, otherwise `0`. `--dry-run` runs nothing and exits `0`.

## Machine servers (from `settings.yml`)

The key `mcp.servers` in `settings.yml` declares servers for every agent that the engine starts on this machine. Put a server for one repository under `repos.<owner/repo>.mcp.servers`. A repository entry replaces the top-level entry with the same name. Details of the key are in [Configuration](../workflow/spec/config.md#mcp-servers-mcpservers).

`apm-flow mcp list` shows these servers in a separate section, with the scope `machine`:

```text
machine servers (settings.yml):
SERVER   TRANSPORT  URL                          REPOSITORY
docs     http       https://mcp.example.com/mcp  (all repositories)
tracker  stdio      -                            owner/repo
```

- Without `--repo`, the list shows the top-level servers and each repository server. With `--repo`, it shows the merged view of that repository.
- The list shows the name, the transport and the URL with secrets removed. It never shows a command, arguments, header names or variable names. With `--json`, the same entries are in `machineServers`.
- `--provider` does not filter this section. A server with `enabled: false` is not listed.
- If `settings.yml` cannot be read, the list shows one warning and still works.

### Doctor warning

Paseo must apply the servers for each provider. `apm-flow doctor` checks this (`mcp.sessionServers`). For each provider in `dispatch.providers` that is not known to apply them, it gives one warning. The warning names the provider and each enabled server. The check never fails. Doctor shows nothing when `mcp.servers` is not set.

Claude, Codex, OpenCode and agy are known to apply the servers (Paseo 0.22.2). CodeBuddy and Muse have the value `unknown`.

A start never fails only because a provider cannot take the servers:

- **`unsupported`.** The engine passes no server to that provider. The run starts, and a `run.mcp` event with `reason: "unsupported"` names the servers.
- **`unknown`.** The engine passes the servers. If Paseo refuses them, the engine starts the agent again without them, and a `run.mcp` event with `reason: "backend-refused"` names the servers.

In both cases the agents of that provider start without the servers. Use a provider that is not named, or declare the server in the provider's own config. `apm-flow mcp list` shows those provider servers.

Two gaps leave no signal:

- **agy and http servers.** Doctor adds a line for agy when an enabled server has the type `http` or `sse`. Paseo drops an http server without an error when the agent does not accept http. Use a `stdio` server for agy, or check the agent.
- **Claude skip.** For some Claude versions, Paseo skips the external servers after an MCP initialize error and gives only a warning. Neither the engine nor the board shows that warning.

### Permissions

An agent must ask before it calls a tool of an MCP server. To allow a tool, add a permission entry in the form `mcp <server>/<tool>`. A glob is allowed in the tool part, for example `mcp docs/search_*`. `<server>` is the name under `mcp.servers`.

### Guidance example

A server helps only when the agents know when to use it. Add a line to `guidance` in `.github/apm/config.yml`:

```yaml
guidance: |
  Use the docs MCP server to look up the public API before you change it.
  Do not paste its output into GitHub text.
```

## Related documents

- [MCP inventory specification](../workflow/spec/mcp.md)
- [Explore report: how agent providers store MCP servers and their authorization](reports/mcp-authorization-model.md)
- [Configuration and repository discovery (`apm-flow repos`)](configuration.md)
