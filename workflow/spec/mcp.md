# MCP server inventory specification

This specification defines `apm-flow mcp list`, the read-only cross-repository MCP server inventory and auth-state classifier (`workflow/lib/mcp.mjs`). It builds on machine-level repository discovery (`workflow/spec/config.md`, `apm-flow repos`) and the provider authorization model (`docs/reports/mcp-authorization-model.md`).

`apm-flow mcp list` never authorizes servers, never modifies provider config files, and never outputs credentials, headers, or tokens.

## Command

```sh
apm-flow mcp list [--json] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe]
```

- Works from any working directory.
- `--provider <name>`: restrict the inventory to one or more supported providers (`claude`, `codex`, `agy`, `codebuddy`). Repeatable or comma-separated. Unknown providers fail with exit code 1.
- `--repo <slug|path>`: restrict the inventory to one repository, matched by slug (case-insensitive) or canonical path from `discoverRepos()`. If the value points to an existing local checkout not yet in the registry, it is inspected read-only (`inspectCheckout(..., { allowWorktree: true })`). Unknown repositories fail.
- `--scan <dir>`: optional read-only scan root passed to `discoverRepos()` (repeatable).
- `--no-probe`: skip live CLI probes (`claude mcp list`, `codex mcp list --json`, `gcloud auth application-default print-identity-token`) and classify purely from config files and environment variables. Note: with probing enabled (the default), `claude mcp list` connects to configured servers and may start project-scope stdio servers from `.mcp.json`.
- `--json`: emit the versioned JSON inventory schema below.

## Provider config locations

Missing files are ignored. Malformed or unreadable files are recorded in `warnings` and never fail the command.

| Provider | Format | User scope | Local scope (per repo) | Project scope (per repo) |
|---|---|---|---|---|
| `claude` | JSON | `$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json` (`mcpServers`) | Same file, `projects["<repo path>"].mcpServers` | `<repo>/.mcp.json` (`mcpServers`) |
| `codex` | TOML | `$CODEX_HOME/config.toml` or `~/.codex/config.toml` (`[mcp_servers.<name>]`) | — | `<repo>/.codex/config.toml` (`[mcp_servers.<name>]`) |
| `codebuddy` | JSONC | First existing of `~/.codebuddy/.mcp.json`, `~/.codebuddy/mcp.json`, `~/.codebuddy.json` (`mcpServers`) | Same file, `projects["<repo path>"].mcpServers` | First existing of `<repo>/.mcp.json`, `<repo>/mcp.json` (`mcpServers`) |
| `agy` | JSON | `~/.gemini/config/mcp_config.json` (`mcpServers`) | — | `<repo>/.agents/mcp_config.json` (`mcpServers`) |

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
| `valid` | Provider probe confirms an active session/token (`claude mcp list` connected, `codex mcp list --json` authenticated, or `gcloud auth application-default print-identity-token` succeeds for `agy` `google_credentials`). |
| `expired` | Provider probe reports an expired token or `invalid_grant` / reauth required. |
| `unknown` | Auth state cannot be read without an agent or live connection (CodeBuddy in-session OAuth, Codex OAuth without live status, agy non-Google remote servers, static/env headers whose env vars are set, or when `--no-probe` is passed). |

### Rollup across providers

Each server records per-provider states in `providerStates[provider]` and computes a top-level `authState` by priority (most actionable first):

`expired` > `missing` > `unknown` > `valid` > `none`

If one provider is `valid` and another is `unknown`, the rollup is `unknown` so the summary never claims all providers are valid when one cannot be verified.

## Secret handling

Header values, environment variable values, `oauth.client_secret`, stdio `args` (hashed in `id`, never emitted raw), URL userinfo, URL fragments, and sensitive query parameters are never included in JSON or formatted output. Unparseable URLs emit `null`, and parse-error warnings report a fixed reason (with line number for TOML) without echoing config text. Only missing environment variable *names* (`missingEnv`) are reported. Query-parameter scrubbing is best-effort based on parameter names; tokens embedded in URL path segments cannot be detected automatically.

## JSON schema (`--json`)

```json
{
  "version": 1,
  "providers": ["claude", "codex", "agy", "codebuddy"],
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
