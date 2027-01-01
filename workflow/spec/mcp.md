# MCP server inventory specification

This specification defines `apm-flow mcp list`, the read-only cross-repository MCP server inventory and auth-state classifier (`workflow/lib/mcp.mjs`). It builds on machine-level repository discovery (`workflow/spec/config.md`, `apm-flow repos`) and the provider authorization model (`docs/reports/mcp-authorization-model.md`).

`apm-flow mcp list` never authorizes servers, never modifies provider config files, and never outputs credentials, headers, or tokens. Only `apm-flow mcp auth` (below) runs provider logins.

## Command

```sh
apm-flow mcp list [--json] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe]
```

- Works from any working directory.
- `--provider <name>`: restrict the inventory to one or more supported providers (`claude`, `codex`, `agy`, `codebuddy`, `muse`). Repeatable or comma-separated. Unknown providers fail with exit code 1.
- `--repo <slug|path>`: restrict the inventory to one repository, matched by slug (case-insensitive) or canonical path from `discoverRepos()`. If the value points to an existing local checkout not yet in the registry, it is inspected read-only (`inspectCheckout(..., { allowWorktree: true })`). Unknown repositories fail.
- `--scan <dir>`: optional read-only scan root passed to `discoverRepos()` (repeatable).
- `--no-probe`: skip live CLI probes (`claude mcp list`, `codex mcp list --json`, `muse mcp list --json`, `gcloud auth application-default print-identity-token`) and classify purely from config files and environment variables. Note: with probing enabled (the default), `claude mcp list` connects to configured servers and may start project-scope stdio servers from `.mcp.json`.
- `--json`: emit the versioned JSON inventory schema below.

## Provider config locations

Missing files are ignored. Malformed or unreadable files are recorded in `warnings` and never fail the command.

| Provider | Format | User scope | Local scope (per repo) | Project scope (per repo) |
|---|---|---|---|---|
| `claude` | JSON | `$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json` (`mcpServers`) | Same file, `projects["<repo path>"].mcpServers` | `<repo>/.mcp.json` (`mcpServers`) |
| `codex` | TOML | `$CODEX_HOME/config.toml` or `~/.codex/config.toml` (`[mcp_servers.<name>]`) | — | `<repo>/.codex/config.toml` (`[mcp_servers.<name>]`) |
| `codebuddy` | JSONC | First existing of `~/.codebuddy/.mcp.json`, `~/.codebuddy/mcp.json`, `~/.codebuddy.json` (`mcpServers`) | Same file, `projects["<repo path>"].mcpServers` | First existing of `<repo>/.mcp.json`, `<repo>/mcp.json` (`mcpServers`) |
| `agy` | JSON | `~/.gemini/config/mcp_config.json` (`mcpServers`) | — | `<repo>/.agents/mcp_config.json` (`mcpServers`) |
| `muse` | JSON | `${XDG_CONFIG_HOME:-~/.config}/muse/settings.json` (`mcpServers`) | — | `<repo>/.mcp.json` (`mcpServers`) |

## De-duplication

Servers shared across repositories or providers are merged into a single entry:

1. **Remote (`http` / `sse`) servers** (configured with `url` or `serverUrl`): keyed by `remote:<canonical-url>`, where scheme and host are lowercased, trailing non-root slashes are removed, userinfo and URL fragments (`#...`) are stripped, and query parameters matching `token|key|secret|auth|password|passwd|pwd|sig|code|jwt|session|cred` are dropped. Unparseable URLs emit `null` and fall back to `other:<lowercased-name>`.
2. **Stdio servers** (configured with `command` and no URL): keyed by `stdio:<lowercased-name>:<command>:<sha256-12>`, where `<sha256-12>` is the first 12 hex characters of the SHA-256 digest of the `\0`-joined `args` array (raw arguments are never emitted).
3. **Other entries**: keyed by `other:<lowercased-name>`.

A user-scope server applies to every target repository in the inventory. If the same server appears under multiple names across providers or repositories, `name` is the lexicographically first name and `aliases` lists all observed names.

## Auth classification

Each server entry has an `authType` (`none`, `env`, `adc`, `oauth`) and an `authState` from the five-value enum:

| `authState` | Meaning |
|---|---|
| `none` | No login needed (stdio server). |
| `missing` | Required environment variable is unset/empty, authorization header is empty, provider probe reports authentication required, or Google ADC credentials file is absent. |
| `valid` | Provider probe confirms an active session/token (`claude mcp list` connected, `codex mcp list --json` authenticated, `muse mcp list --json` logged in, or `gcloud auth application-default print-identity-token` succeeds for `agy` `google_credentials`). |
| `expired` | Provider probe reports an expired token or `invalid_grant` / reauth required. |
| `unknown` | Auth state cannot be read without an agent or live connection (CodeBuddy in-session OAuth, Codex OAuth without live status, agy non-Google remote servers, static/env headers whose env vars are set, or when `--no-probe` is passed). |

### Rollup across providers

Each server records per-provider states in `providerStates[provider]` and computes a top-level `authState` by priority (most actionable first):

`expired` > `missing` > `unknown` > `valid` > `none`

If one provider is `valid` and another is `unknown`, the rollup is `unknown` so the summary never claims all providers are valid when one cannot be verified.

## Machine servers

The key `mcp.servers` in `settings.yml` declares servers that the engine gives to each agent at start ([config](config.md#mcp-servers-mcpservers)). The inventory reports them in the top-level field `machineServers`, apart from `servers`, because no provider owns them: their variables live in the environment of the engine, and they have no provider login. `mcp auth` does not change and does not act on them.

- **Scope.** Each entry has the scope `machine`. `repo` is `null` for an entry of the top-level `mcp.servers`. It is the slug for an entry of `repos.<owner/repo>.mcp.servers`.
- **Fields.** An entry holds `name`, `scope`, `repo`, `transport` (`stdio`, `http` or `sse`) and `url`. `url` goes through `sanitizeUrl()` and is `null` for `stdio`. The projection is an allowlist. A command, `args`, `env`, a header name or a variable name never appears.
- **Without `--repo`.** The list holds the top-level entries and each `repos.*` entry.
- **With `--repo`.** The list shows the merged view of each selected repository. An entry of `repos.<slug>` replaces the top-level entry with the same name.
- **Filters.** `--provider` does not filter these entries. An entry with `enabled: false` is not listed, as the doctor check ignores it. A disabled entry of `repos.<slug>` still replaces the top-level entry of the same name, so `--repo <slug>` does not list that server. An entry whose `type` is not `stdio`, `http` or `sse` is not listed.
- **Errors.** A `settings.yml` that cannot be read or parsed adds one `warnings` entry with `provider` `settings`, `file` `settings.yml` and the fixed reason `unreadable settings.yml`. The command does not fail.
- **Text.** The section `machine servers (settings.yml):` has the columns SERVER, TRANSPORT, URL and REPOSITORY. `INVENTORY_VERSION` stays 1, because the field is additive.

### Provider support and the doctor check

Each provider adapter declares `capabilities.sessionMcp`: `supported`, `unsupported` or `unknown`. The value says whether Paseo applies the create option `mcpServers` for that provider. `unknown` is the value when no evidence shows what Paseo does. `capabilityGaps()` leaves `sessionMcp` out, so `provider.capabilities` does not change.

Values and sources (Paseo 0.22.2, `@getpaseo/server`, `dist/server/server/agent/`):

| Provider | `sessionMcp` | Source |
|---|---|---|
| claude | `supported` | `providers/claude/agent.js`: `supportsMcpServers: true`. For some Claude versions Paseo skips the external servers after an MCP initialize error and gives only a warning. |
| codex | `supported` | `providers/codex-app-server-agent.js`: `supportsMcpServers: true`. |
| opencode | `supported` | `providers/opencode-agent.js` and `providers/opencode/v2/capabilities.js`. |
| agy | `supported` | agy runs as `agy acp`. `providers/acp-agent.js` sets `supportsMcpServers: true` for an ACP provider by default. |
| codebuddy, muse | `unknown` | No Paseo source that shows how Paseo starts them was readable. A value without evidence stays `unknown`. |

An adapter that Paseo starts over ACP also declares the fact `sessionMcpHttp: "may-drop"` (today: agy). `acpMcpServers()` in Paseo removes every http server when the agent reports `mcpCapabilities.http === false`. Paseo gives no error and no signal for this. The fact is plain data and is not part of `capabilities`.

The doctor check `mcp.sessionServers` reads the resolved `config.mcp.servers` (the top-level entries merged with `repos.<owner/repo>`) and the providers of `dispatch.providers`. It gives a `warn` line for each provider whose `sessionMcp` is `unknown` or `unsupported`. The line names the provider, its value and each enabled server name. It gives one more line for a provider with `sessionMcpHttp: "may-drop"` when an enabled server has the type `http` or `sse`. That line names the provider and those servers, and says that Paseo can drop an http server when the agent does not accept http. The check never has the level `error`. With no enabled server, doctor adds no line.

What the engine does for each value at a start is in [engine](engine.md) (MCP servers).

Gaps that the engine cannot see:

- **ACP http filter.** Paseo drops an http server for an ACP agent without an error. Only the doctor line shows the risk.
- **Claude skip.** Paseo can skip the external servers for some Claude versions and emits only a warning. No signal that the engine already reads carries that warning, and the engine does not read agent timelines for it. The engine adds no `dropped` event.

## Secret handling

Header values, environment variable values, `oauth.client_secret`, stdio `args` (hashed in `id`, never emitted raw), URL userinfo, URL fragments, and sensitive query parameters are never included in JSON or formatted output. Unparseable URLs emit `null`, and parse-error warnings report a fixed reason (with line number for TOML) without echoing config text. Only missing environment variable *names* (`missingEnv`) are reported. Query-parameter scrubbing is best-effort based on parameter names; tokens embedded in URL path segments cannot be detected automatically.

## Batch authorization (`apm-flow mcp auth`)

```sh
apm-flow mcp auth [--expired-only] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe] [--dry-run]
```

Implemented in `workflow/lib/mcp-auth.mjs` on top of the inventory above (the filters mean the same as for `mcp list`).

1. **Targets.** Each `providerStates[provider]` with `authType` `oauth` or `adc` that is not `disabled` and whose `authState` is `missing`, `expired` or `unknown` (with `--expired-only`: `missing` or `expired`). `valid`, `none` and `env` entries are skipped, with the reason reported.
2. **Units.** One login per `(provider, server id)`: a server shared by several repositories is authorized once, and the unit records every repository it covers. All agy `google_credentials` servers share one unit (`agy:adc`).
3. **Login commands.** claude: `claude mcp login <name>`; codex: `codex mcp login <name>`; muse: `muse mcp login <name>`; agy ADC: `gcloud auth application-default login`. `<name>` is the server's name in that provider's config. CodeBuddy and agy non-Google OAuth have no headless login: they are reported as left to do by hand, with an instruction.
4. **Execution.** Units run one at a time with the terminal attached; output is the provider's own. The command never reads, stores or prints tokens.
5. **Output.** First the plan (`will authorize:` / `would authorize:` with `--dry-run`), then `authorized`, `failed` (with reason), `left to do by hand` and `skipped` groups.
6. **Failure.** A failed, throwing or unsupported unit never aborts the batch. Exit code 1 when any unit failed or needs a manual login; 0 otherwise. `--dry-run` runs no login and always exits 0.

## JSON schema (`--json`)

```json
{
  "version": 1,
  "providers": ["claude", "codex", "agy", "codebuddy", "muse"],
  "repositories": [
    {
      "slug": "owner/repo",
      "path": "/abs/path/to/repo",
      "source": "registry",
      "serverCount": 2
    }
  ],
  "servers": [
    {
      "id": "remote:https://mcp.figma.com/mcp",
      "name": "figma",
      "aliases": ["figma", "figma-codex"],
      "transport": "http",
      "url": "https://mcp.figma.com/mcp",
      "command": null,
      "authType": "oauth",
      "authState": "expired",
      "providers": ["claude", "codebuddy", "codex"],
      "repositories": ["owner/repo-a", "owner/repo-b"],
      "scopes": ["user"],
      "providerStates": {
        "claude": {
          "authType": "oauth",
          "authState": "expired",
          "scopes": ["user"],
          "detail": "claude mcp list reports expired auth"
        }
      },
      "locations": [
        {
          "provider": "claude",
          "scope": "user",
          "name": "figma",
          "repo": null,
          "file": "/Users/alice/.claude.json"
        }
      ]
    }
  ],
  "machineServers": [
    {
      "name": "docs",
      "scope": "machine",
      "repo": null,
      "transport": "http",
      "url": "https://mcp.example.com/mcp"
    }
  ],
  "warnings": [
    {
      "provider": "claude",
      "file": "/abs/path/.mcp.json",
      "repo": "owner/repo",
      "reason": "invalid JSON"
    }
  ],
  "skipped": []
}
```
