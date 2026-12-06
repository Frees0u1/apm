# 2. Paseo as the platform

In the new architecture Paseo is the first-class runtime: every worker and the overseer are Paseo agents, the engine runs inside the APM plugin, and the board is where the maintainer watches and adjusts all of it. Plain CLI processes and a host agent's own subagents remain only as extension points.

This page records what Paseo already offers, checked on this machine against Paseo **0.19.1**, the `paseo` CLI and the type definitions shipped in `node_modules/@getpaseo/plugin` and `node_modules/@getpaseo/client`. Items marked *spike* must be confirmed by a short prototype before the implementation relies on them.

## 2.1 What the plugin server can do

The APM board already runs as a Paseo plugin (`paseo-plugin.json`, `index.server.ts`). Its server side runs as a process supervised by the Paseo daemon. It is not sandboxed: Paseo lists plugins as "trusted, unsandboxed", so it can run `gh` and `git`.

| Capability | API | Use in APM |
|---|---|---|
| Create an agent | `paseo.agents.create({config, cwd, prompt, title, labels, metadata, env, worktree, git, parent, background, autoArchive, outputSchema, idempotencyKey})` | The launcher. `labels` and `metadata` carry repo, issue, PR, role and run id. `idempotencyKey` = run id makes a retried start safe. |
| Structured final output | `outputSchema` on create | The worker's report as JSON validated against `workflow/spec/report.schema.json`. No posting step is needed in the worker. |
| Lifecycle events | `addHook("agent.turn.after", …)` with `outcome: completed / failed / canceled`; `agent.close.after`; `agent.archive.after`; `agent.create.after` | Liveness and the end of a run, pushed by the platform instead of polled. |
| Read the result | `paseo.agents.ref(id).timeline.refetch({direction: "tail", wholeTurns: true})` | Fallback delivery: the report block from the last turn. |
| Permission requests | `agent.permission.before` (notification) + `handle.respondToPermission(...)`; `pendingPermissions` on the agent | A **permission broker**: APM answers by role policy, and anything outside policy stays pending for the maintainer in Paseo. |
| Talk to an agent | `handle.send(text)`, `run(text)`, `waitForFinish()` | Wake the overseer with a decision request; continue a worker for a revise round. |
| Agent state | `handle.status`, `activeTurn`, `lastError`, `lastUsage`, `metadata`, `setMetadata` | Status and board, without pids. |
| Provider quota | `paseo usage ls --json` (windows per account, `fetchedAt`); `paseo.providers` actions; `registerUsageSource` | Replace APM's own CLI probes (`claude -p ok`, `agy usage`) with the cached platform report. |
| Worktrees | `worktree` / `git` on create (`branch-off`, `checkout-branch`, `checkout-pr`); `paseo worktree ls/create/archive`; `registerWorktreeManager` | Paseo-managed worktrees per issue branch or PR, archived when the run is recorded. |
| Push to the board | `server.handle(subscriptionContract, …)` with `push(event)` | Live board updates without polling files. |
| Notify the maintainer | `server.notifications.send(...)` | "PR #144 waits for a verdict", "decision needed". |
| Settings | `registerSettings(zodSchema)` | Board-side settings (already used for repos and checkouts). |

CLI equivalents exist for everything an agent itself may need (`paseo run --label --mode --thinking --new-workspace worktree --worktree-mode --output-schema --no-wait`, `paseo send`, `paseo wait`, `paseo inspect`, `paseo permit`, `paseo heartbeat`, `paseo schedule`).

## 2.2 Providers

`paseo ls --json` shows agents on `codebuddy-code/<model>`, `claude/<model>` and Antigravity, and `paseo provider ls/models` lists what is installed. The four providers APM supports today (claude, codex, agy, codebuddy) are all Paseo providers. Model and effort map to `config.model` and the `thinking` option. *Spike:* confirm that every model tier in `apm-flow model` and every effort level maps to a Paseo model id and thinking option for each provider.

## 2.3 What this changes in APM

| Today | With Paseo as the platform |
|---|---|
| Detached `child.unref()` processes, liveness by pid and a 240-minute TTL | Agents with platform state; the end of a run is an event |
| Overseer subagents with no pid | Every role is a top-level Paseo agent with labels |
| Report posted by the worker through `gh` | Report returned in the last message (or the outbox file) and published by the engine |
| Headless allowlists that refuse for good | Permission broker: role policy answers, the rest is a pending request the maintainer sees |
| One-shot `apm-flow watch` re-armed by an LLM | A resident engine in the plugin; the overseer is woken with `send` |
| Quota probes that start provider CLIs | Paseo usage reports |
| Hand-made `.worktrees/issue-<n>` | Paseo-managed worktrees |
| Board reads state files without locks | Board subscribes to engine events |

## 2.4 Risks and spikes

All five spikes ran on 2026-12-06; the verdicts are in 2.5 and the design changes they forced are in 3.3–3.5. Summary: S1 confirmed with gaps (no auto-restart, hook events lost during reload, so the engine reconciles by label on its own connection), S2 confirmed for Claude, S3 refuted outside Codex (schema in the prompt, re-ask), S4 needs a mapping table, S5 confirmed (`workspaceId` required, no `autoArchive` on workers).

1. **Plugin process lifetime.** The engine must run whenever the daemon runs, not only while a board tab is open. *Spike:* confirm that the plugin server starts with the daemon and survives with no client attached; if not, host the engine in a `paseo schedule`d or daemon-supervised script that uses the same library.
2. **Permission broker latency.** `agent.permission.before` does not wait, so APM answers after the fact through `respondToPermission`. *Spike:* measure the gap and confirm that a request APM does not answer stays pending (and is shown in Paseo) instead of timing out as refused.
3. **Structured output per provider.** *Spike:* confirm that `outputSchema` works for codebuddy-code, claude, codex and antigravity. Where it does not, the engine falls back to the report block in the last turn, then to the outbox file (3.4).
4. **Version floor.** Raise `requirements.paseo` in `paseo-plugin.json` to the version that has every API used (at least 0.19.x), and have `apm-flow doctor` check it.
5. **Sandboxed agents and the state directory.** Workers in a sandbox may not write outside their worktree. The outbox therefore lives inside the worktree (git-ignored), not in the state directory.

## 2.5 Spike results (2026-12-06)

Run on this machine against the Paseo daemon **0.19.1** (`paseo --version`, `daemonVersion` in `~/.paseo/daemon.log`). The repository's SDK packages are older: `@getpaseo/plugin` and `@getpaseo/client` **0.18.2** in `node_modules`. They worked against the 0.19.1 daemon without change. Runtime behavior was read from the daemon code inside `/Applications/Paseo.app/Contents/Resources/app.asar` (`@getpaseo/server/dist/server/server/plugins/*`). Every test agent was titled `[spike] …`, labelled `apm.spike=1`, ran on the cheapest model, and was archived and then deleted at the end, with its workspace archived.

### S1 Plugin server lifetime: confirmed, with two gaps

**Verdict.** The plugin server starts with the daemon, does not depend on a client, and can run timers and long work. But nothing restarts it after a crash, hook events are not replayed, and the PaseoApi is not handed to the contribution itself.

**Evidence.**

- The daemon starts every enabled plugin in its bootstrap (`plugins/index.js` `start()`: it loops over `config.plugins` when `pluginsEnabled` is true). No board or client is involved.
- `paseo plugin logs apm --json`: "Loading plugin" at 03:51:40Z and "Plugin ready" at 03:51:41Z. The daemon (pid 3044) started at 03:51:39Z. After a reload at 06:11:21Z the APM server is pid 67243 (`Paseo Helper … plugins/plugin-process.js`, parent 3044), and it was still running 2 h 20 min later.
- Timers work. The `agent-usage-plugin` server runs a `setInterval` scan (`server/service.ts:303`); its log shows a scan every few minutes for hours.
- Lifecycle: the contribution returns a cleanup function, which runs on stop (`plugin-process.js` `shutdown()`). Logs: `paseo plugin logs <id>` and `~/.paseo/daemon.log`. Controls: `paseo plugin reload|enable|disable`.
- No restart on crash. `runtime.js` `handleChildClose()` removes the plugin and sends a "Plugin process exited" notification. It does not start it again. `paseo plugin ls` then shows `failed`.
- Hook events are fire-and-forget. `runtime.js` `emit()` sends each event only to plugins loaded at that moment, and `agent.turn.after` has `waits: false` (`lifecycle.d.ts`, `pluginHookRegistry`). An event during a reload, a crash or daemon start-up is lost.
- PaseoApi: `PluginHandlerContext` (RPC handlers) and `PluginHookContext` (hooks) carry `paseo`. `PluginServerContext`, the object `contribute()` receives, does not (`server/contracts.d.ts`). The process creates the API before it calls `contribute()` (`plugin-process.js` `initialize()`), but does not pass it in. The installed APM plugin already uses it only inside handlers and the `agent.turn.after` hook (`index.server.ts:97`).
- A plugin process can open its own connection instead. A standalone script connected to `ws://127.0.0.1:6767/ws` with the `DaemonClient` from `@getpaseo/client/internal/daemon-client` and `localCredential` read from `~/.paseo/local-credential` (S5). The credential file is rewritten when the daemon starts, so it must be read again on each connect.

**Design consequence.**

- The engine host in 3.1 stands. The engine's tick loop must not wait for a hook to get a PaseoApi. It opens its own daemon connection at start-up (local credential, read on every reconnect), or uses the first context a hook or handler supplies. Prefer the own connection: it does not depend on traffic.
- Events are hints, not the record. 3.5 step 2 must list agents by label (`apm.run`) on start-up and on every tick, and derive `ended`/`lost` from agent status. That covers events lost during a reload or crash.
- 2.4 risk 1 changes from "lifetime" to "supervision". A crashed engine stays down until `paseo plugin reload apm` or a daemon restart. `apm-flow doctor` and the board must show the plugin status and the engine's last tick (`engine.json`), and the overseer start-up must check it.

### S2 Permission requests: confirmed (Claude)

**Verdict.** A request APM does not answer stays pending. It is not refused on a timeout. An answer from the CLI or the SDK resumes the agent at once.

**Evidence.**

- `paseo run --provider claude/claude-haiku-5-5 --mode default` ("Always Ask") with the prompt "run `ls /tmp`". The request appeared in `paseo permit ls --json` (`permission-d11272ba…`, tool `Bash`) and in `paseo inspect <id> --json` `PendingPermissions`, with status `running`.
- It was still pending 3 min 40 s later (08:24:40Z to 08:28:20Z).
- `paseo permit allow <agent> <req>`: 211 ms for the command. The agent ran `ls /tmp` and was idle 3.7 s after the allow.
- SDK path (S5): `handle.respondToPermission({requestId, response: {behavior: "allow"}})` resolved in 1 ms. The `agent_update` stream showed `pending=1` and then `pending=0` within the same 0.1 s. `waitForFinish()` returns `status: "permission"` while a request is pending, so a caller can tell "waiting" from "finished".
- Answering an already answered request again did not raise an error.
- Only Claude was tested. Antigravity's default Paseo mode is `full-access`, so it does not ask at all. Codex (`auto-review`) and CodeBuddy (`default` = Always Ask) were not tested.

**Design consequence.** None for 3.6: the broker plus "pending for the maintainer" works as designed, and the run state `waiting` (3.2) maps to `pendingPermissions` not empty. Mode ids are provider-specific (`plan`, `default`, `acceptEdits`, `auto`, `bypassPermissions` for Claude), so the policy compiler reads them from the agent's `AvailableModes` or the provider catalog, not from APM's own names.

### S3 Structured output per provider: refuted as a platform guarantee

**Verdict.** Only Codex enforces `outputSchema` natively. Claude and CodeBuddy ignore it without an error. Antigravity refuses it, and the agent fails. The `paseo run --output-schema` CLI works for three providers only because the CLI itself wraps the prompt and retries.

**Evidence.**

Schema: `{answer: integer, word: string}`, required, no extra keys. Prompt: "Do not use any tools. Compute 2+2 and give the English word."

| Provider (model, thinking) | `paseo run --output-schema` | `agents.create({outputSchema})`, last message |
|---|---|---|
| claude (`claude-haiku-5-5`, off) | `{"answer":4,"word":"four"}`, about 4 s | `"Four."`: not JSON |
| codex (`gpt-6-luna`, low) | `{"answer":4,"word":"four"}` | `{"answer":4,"word":"four"}`: enforced |
| codebuddy-code (`hy4flash-free`, enabled) | `{"answer":4,"word":"four"}` | `"2+2 = 4 → **four**"`: not JSON |
| antigravity (`gemini-4-carbon`, low) | exit 1, `OUTPUT_SCHEMA_FAILED: Provider does not support prompt.output_schema` | agent in status `error`, same message |

- The CLI result is printed on stdout only. `paseo logs` for the Claude agent shows why it worked: the CLI appended "You must respond with JSON only that matches this JSON Schema: …" to the prompt. The CLI then validates the reply and sends a retry prompt when it is invalid (`@getpaseo/cli` run command, the same loop as the daemon's internal `getStructuredAgentResponse` in `agent/agent-response-loop.js`, up to 2 retries).
- The reply sits in the last assistant message: `waitForFinish().lastMessage`, or the last turn from `timeline.refetch({direction: "tail", limit: 1, wholeTurns: true})`. Paseo stores no separate structured result.

**Design consequence.**

- 2.1 row "Structured final output" and 3.4 source 1 are wrong as written. Do not pass `outputSchema` to `agents.create`, except for Codex. For Antigravity it fails the run.
- The launcher adds the report contract to the prompt itself: the report schema (`workflow/spec/report.schema.json`) and "end with one JSON block". The publisher parses the last assistant message, validates it, and on failure sends one corrective `send` ("Respond again with JSON only …"), up to two times, before the outbox and the other fallbacks in 3.4. This is the same loop the Paseo CLI uses, so it works for every provider.
- A worker's final message is long, so the parser takes the last fenced JSON block, not the whole message. The current `apm-report` block format can stay, with a JSON variant.
- 05 W3 ("structured output") becomes "report contract in the prompt, parse, validate, re-ask". Acceptance A3 still holds through the last-turn path.

### S4 Model and thinking mapping: partially confirmed

**Verdict.** Every APM tier maps to a Paseo model id, and most efforts map to a thinking option, but not by name. The launcher needs a translation layer. CodeBuddy effort cannot be expressed through Paseo.

**Evidence.** APM's built-in tiers and efforts are in `workflow/lib/providers.mjs:10-125`; the resolved local config is in `node bin/apm-flow.mjs model`. Paseo's ids and thinking options come from `paseo provider models <p> --json`.

| APM provider | APM tier or value | Paseo `provider/model` | APM effort | Paseo `thinkingOptionId` |
|---|---|---|---|---|
| `claude` | light = `haiku` | `claude/claude-haiku-5-5` | low / medium / high | `low` / `medium` / `high` (also `off`, `xhigh`, `max`) |
| `claude` | standard = `sonnet` | `claude/claude-sonnet-5-5` | low / medium / high | same (no `off` on 5.5) |
| `claude` | deep = `opus` | `claude/claude-opus-5-5` (Paseo also lists the alias `opus`) | low / medium / high | same |
| `codex` | none built in | e.g. `codex/gpt-6.2-sol`, `codex/gpt-6-luna` | none built in | `low`…`max`, plus `ultra` on most models |
| `agy` | `gemini-4-carbon-low` | `antigravity/gemini-4-carbon` | (in the name) `low` | `low` |
| `agy` | `gemini-4-neon-medium` / `-high` / `-xhigh` | `antigravity/gemini-4-neon` | (in the name) | `medium` / `high` / `xhigh` |
| `agy` (`claude-gpt` pool) | `claude-sonnet-5-5-high`, `claude-opus-5-5-medium` | `antigravity/claude-sonnet-5-5`, `antigravity/claude-opus-5-5` | (in the name) | `low` / `medium` / `high` only |
| `codebuddy` | light = `hy4flash` | `codebuddy-code/hy4flash` (and `hy4flash-free`) | low / medium / high | only `enabled` or `high` |
| `codebuddy` | standard = `hy4std`, deep = `deepseek-v4-pro` | `codebuddy-code/hy4std`, `codebuddy-code/deepseek-v4-pro` | as above | as above |
| `codebuddy` (local config) | `deepseek-v4.1-flash`, `glm-5.2` | same ids under `codebuddy-code/` | as above | as above |

Gaps:

1. **Provider names differ.** APM `agy` is Paseo `antigravity`; APM `codebuddy` is Paseo `codebuddy-code`.
2. **Claude aliases.** Paseo lists `opus` as an id, but not `haiku` or `sonnet`. The launcher must resolve aliases to full ids from the catalog.
3. **Antigravity encodes effort in the model name.** Paseo splits it into model plus thinking. The launcher must strip the `-low|-medium|-high|-xhigh` suffix. Antigravity's Claude models stop at `high`, and `gemini-4-carbon` has no `xhigh`.
4. **CodeBuddy effort.** APM passes `--effort low|medium|high`. Paseo offers only `enabled` and `high`. Map low and medium to `enabled` and high to `high`, and say so in `apm-flow model`.
5. **Codex has no tiers in APM.** The profile must name Codex models, or the kit adds defaults (for example light `gpt-6-luna`, standard `gpt-6.2-sol`, deep `gpt-6.2-astra`).
6. **Efforts beyond APM's set.** Paseo offers `off`, `xhigh`, `max` and `ultra`. APM's config should accept any thinking id the catalog lists for that model, checked by `doctor`.
7. **Quota.** `paseo usage ls --json` returned claude (`five_hour`, `weekly`), codex (`five_hour`, `weekly`) and antigravity (Gemini and "Claude and GPT" windows). The Antigravity report has `refresh: "manual"` and was 65 min old. There is no CodeBuddy usage source. The quota gate keeps a probe or a "no data" rule for CodeBuddy, and treats an old `fetchedAt` as unknown.

**Design consequence.** 3.3 `admit()` returns `{provider, model, thinking}` in Paseo terms. A small table per provider (name, alias, suffix and effort rules) lives next to `PROVIDERS` and is checked against `paseo provider models --json` by `doctor`. 04's run policy keeps APM's tier and effort words for people and stores the resolved Paseo ids in the run record (3.2 already has `provider`, `model`, `thinking`).

### S5 Client SDK end to end: confirmed

**Verdict.** The end of a turn is observable without polling. Labels, metadata, `autoArchive` and `idempotencyKey` behave as the design assumes.

**Evidence.** Script `s5.mjs` (kept outside the repository). It connects with the `DaemonClient` and `localCredential` as in S1, then wraps the client with `createPaseoApi`.

- `agents.list({filter: {labels: {"apm.spike": "1"}, includeArchived: true}})` returned exactly the spike agents.
- `agents.create({…, labels, metadata: {"apm.run": key}, autoArchive: true, idempotencyKey: key})` returned the agent in 0.2 s. A second `create` with the same key returned **the same agent id**.
- `agents.list({…, subscribe: {}})` plus `agents.subscribe(handler)` pushed `upsert` updates: `initializing → idle → running`, `running, pending=1`, `running, pending=0` after the SDK answer, then `idle` 5.0 s after creation. Archiving an agent arrives as `{kind: "remove", agentId}` on a subscription that excludes archived agents.
- `autoArchive: true` archived the agent about 4 s after its turn ended (status `closed`, `archivedAt` set). Metadata survived (`{"apm.run": …}`).
- `timeline.refetch({direction: "tail", limit: 1, wholeTurns: true})` returned the last turn: `user_message`, `tool_call`, `assistant_message`.
- Every `create` without `workspaceId` made a new workspace in the same directory (ten for ten agents here).

**Design consequence.**

- The engine can subscribe to agent updates, filtered by its labels, and does not need `agent.turn.after` to see a run end. Keep the hook as a second signal and the label sweep (S1) as the fallback.
- Do not set `autoArchive` on workers. It archives as soon as the first turn ends, before the publisher has read the report or decided on a revise round. The publisher archives after `published` (3.4).
- The launcher passes a `workspaceId` (one per worktree, made with `workspaces.create`), or the Paseo sidebar fills with one workspace per run.
- `idempotencyKey` = run id is safe for retried starts, as 3.3 says.

### Test agents

All were created by this spike and are deleted. Their ten workspaces are archived.

| Agent | Provider/model | Purpose | Final state |
|---|---|---|---|
| `7ea30e07` | claude/claude-haiku-5-5 | S2 permission (CLI) | archived, deleted |
| `e60a05dd` | claude/claude-haiku-5-5 | S3 CLI schema | archived, deleted |
| `55bb21b9` | codex/gpt-6-luna | S3 CLI schema | archived, deleted |
| `dfcec0dc` | codebuddy-code/hy4flash-free | S3 CLI schema | archived, deleted |
| `5d3f5d69` | antigravity/gemini-4-carbon | S3 CLI schema (failed) | archived, deleted |
| `28ce0aab` | claude/claude-haiku-5-5 | S5 SDK, permission via SDK, autoArchive | auto-archived, deleted |
| `167df14a` | claude/claude-haiku-5-5 | S3 SDK schema | archived, deleted |
| `2deb9433` | codex/gpt-6-luna | S3 SDK schema | archived, deleted |
| `9ce665d9` | codebuddy-code/hy4flash-free | S3 SDK schema | archived, deleted |
| `d9275efd` | antigravity/gemini-4-carbon | S3 SDK schema (failed) | archived, deleted |
