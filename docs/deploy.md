# Deployment ledger (`apm-flow deploy`)

APM keeps a durable, host-local record of every deployment in `deployments.jsonl` inside the repository's state directory (`${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<name>/`, printed by `apm-flow state`). Nothing is written to GitHub. Both the CLI (`apm-flow deploy`) and the Paseo board's read-only server helper (`server/deployments.ts`) read the same file.

## Record format

`deployments.jsonl` stores one JSON object per line, one line per deployment:

```json
{
  "id": "a1b2c3d-20261206T060000Z",
  "repo": "owner/name",
  "sha": "abcdef1234567890",
  "ref": "main",
  "status": "succeeded",
  "startedAt": "2026-12-06T06:00:00.000Z",
  "endedAt": "2026-12-06T06:02:30.000Z",
  "actor": "deployer",
  "agentId": "agent-1",
  "run": "run-42",
  "summary": "deployed v1.2.3",
  "links": ["https://example.com/release/1"],
  "failure": null
}
```

- `status` is `"running"` while in progress, and `"succeeded"`, `"failed"`, or `"needs-user"` once finished.
- Writes are serialized under a state-directory mutex (`deployments.jsonl.lock`) and applied via atomic temp-file rename so readers never observe a partial line.
- Starting a deployment appends a new `running` line with a generated `id` (a short hash plus the start time). Ending it updates that line in place with `endedAt` and the result. A retry is a new deployment with its own `id`; completed lines are never overwritten.
- Unlike an overseer's session records (`agents.md`, `handled.txt`, `acks/`, `holds/`), `deployments.jsonl` is not archived when a new overseer takes over.

## CLI commands

### Record a deployment start

```sh
apm-flow deploy record --start --sha <sha> [--ref <ref>] [--actor <name>] [--agent <id>] [--run <id>] [--repo <owner/name>]
```

Appends a `running` line to `deployments.jsonl` and prints the generated deployment `id` on stdout.

### Record a deployment result

```sh
apm-flow deploy record --end --id <id> --status <succeeded|failed|needs-user> \
  [--summary <text>] [--link <url>]... [--failure <text>] \
  [--agent <id>] [--run <id>] [--actor <name>] [--repo <owner/name>]
```

Updates the matching `running` deployment with `endedAt` and the final status. `--link` may be repeated to attach multiple URLs.

### List deployments

```sh
apm-flow deploy list [--repo <owner/name>] [--limit <n>] [--json]
```

Reads `deployments.jsonl` read-only and prints deployments newest first (by `startedAt`, breaking ties by later file order). Missing files return an empty list without creating the state directory. Malformed lines are skipped with a warning on stderr while keeping `--json` stdout valid JSON.
