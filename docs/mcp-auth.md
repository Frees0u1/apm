# MCP server inventory and authorization

`apm-flow mcp list` inspects every MCP server configured across the APM repositories on your machine (`apm-flow repos`) and prints a single de-duplicated summary: each server, the provider(s) exposing it, the repositories using it, and its authorization state.

`apm-flow mcp list` never authorizes servers, never modifies provider configs, and never prints secrets or tokens. By default it runs live provider probes (`claude mcp list`, `codex mcp list --json`, `gcloud`); note that `claude mcp list` connects to configured servers and may start project-scope stdio servers from `.mcp.json` — pass `--no-probe` to inspect config files only. Batch authorization is `apm-flow mcp auth` (see [Batch authorization](#batch-authorization)).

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
| `--no-probe` | Skip live CLI probes (`claude mcp list`, `codex mcp list --json`, `gcloud`) and classify purely from config files and environment variables. |

## Where each provider stores MCP servers

| Provider | User scope | Local scope (per repo) | Project scope (per repo) |
|---|---|---|---|
| **claude** | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`), `mcpServers` | Same file, `projects["<repo>"].mcpServers` | `<repo>/.mcp.json` |
| **codex** | `~/.codex/config.toml` (`$CODEX_HOME/config.toml`), `[mcp_servers.<name>]` | — | `<repo>/.codex/config.toml` |
| **codebuddy** | First existing of `~/.codebuddy/.mcp.json`, `~/.codebuddy/mcp.json`, `~/.codebuddy.json` (JSONC) | Same file, `projects["<repo>"].mcpServers` | First existing of `<repo>/.mcp.json`, `<repo>/mcp.json` (JSONC) |
| **agy** | `~/.gemini/config/mcp_config.json`, `mcpServers` | — | `<repo>/.agents/mcp_config.json` |

Shared servers (for example, the same remote URL configured in multiple repositories or across `claude`, `codex` and `codebuddy`) appear once in the summary, listing every provider and repository that uses them. Repositories with no MCP servers and malformed config files are reported separately without failing the command.

## Authorization states

| State | Meaning |
|---|---|
| `none` | Stdio server (`command`/`args`) — no login needed. |
| `valid` | Provider probe confirms valid credentials (e.g. `claude mcp list` reports Connected, `codex mcp list --json` reports authenticated, or `gcloud` confirms Google ADC for `agy`). |
| `missing` | Login or credential is missing (unset env var in `headers` / `http_headers` / `bearer_token_env_var` / `env_http_headers`, empty authorization header, `claude mcp list` reports `! Needs authentication`, `codex mcp list --json` reports missing auth, or missing Google ADC file when probing is enabled). |
| `expired` | Provider probe reports expired credentials (`token expired` / `invalid_grant`). |
| `unknown` | Live auth state cannot be read without an agent or live connection (CodeBuddy in-session OAuth, Codex OAuth token in Keychain/credential store, `agy` non-Google remote servers, static headers whose env vars are set, or when `--no-probe` is used). |

When multiple providers expose the same server with different states, the per-provider breakdown is shown beneath the server row, and the summary column rolls up to the most actionable state (`expired` > `missing` > `unknown` > `valid` > `none`).

## Batch authorization

`apm-flow mcp auth [--expired-only] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe] [--dry-run]` takes the same inventory and runs each provider's own login for every OAuth/ADC server that needs one.

```sh
apm-flow mcp auth --dry-run          # show what would be authorized, change nothing
apm-flow mcp auth                    # authorize everything that is not valid
apm-flow mcp auth --expired-only     # only servers reported missing or expired
apm-flow mcp auth --provider claude
```

| Provider | Login run |
|---|---|
| claude | `claude mcp login <server>` |
| codex | `codex mcp login <server>` |
| agy (`google_credentials`) | `gcloud auth application-default login` |
| codebuddy, agy non-Google OAuth | none: listed as "left to do by hand" (click Connect in CodeBuddy; authorize through claude or codex and use a static header for agy) |

- A per-user token authorizes a shared server once per provider, however many repositories use it; one gcloud login covers every agy Google-credential server. The summary shows which repositories each login covers.
- By default every OAuth/ADC server that is not `valid` is a target, including `unknown` ones; `--expired-only` limits the run to `missing` and `expired`. Env/API-key servers and stdio servers are skipped.
- The command prints what it will authorize, then what succeeded, failed, is left to do by hand and was skipped (with the reason). The provider's login runs attached to your terminal; apm-flow never reads, stores or prints tokens.
- A failed or unsupported login does not stop the batch. The exit code is 1 when anything failed or needs a manual login, otherwise 0. `--dry-run` runs nothing and exits 0.

## Related documents

- [MCP inventory specification](../workflow/spec/mcp.md)
- [Explore report: how agent providers store MCP servers and their authorization](reports/mcp-authorization-model.md)
- [Configuration and repository discovery (`apm-flow repos`)](configuration.md)
