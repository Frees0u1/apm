# Exploration: APM without Paseo

Status: exploration only. This page changes no behavior. Issue: #2005. Epic: #2002.

This page lists what Paseo gives APM today. For each item, it says what a standalone APM must supply instead. It gives a first approach, a size and the main risk for each item. Then it gives an order of steps and a short comparison with the runtime layer of Gas City.

The epic sets two limits, and this page keeps them. The backend interface and its method names stay as they are. No capabilities object, mutable session metadata, config fingerprint or routing backend is added until a second backend needs one.

**Unknown** marks a fact that this page could not check. Each mark says what would settle the fact.

## What exists today

The engine core does not import Paseo. It talks to agents through one backend object.

- **The contract.** [backend.d.mts](../../workflow/lib/engine/backend.d.mts) types the contract. The required methods are `create`, `list`, `status`, `lastTurn`, `send`, `respondToPermission` and `archive`. The engine finds the optional methods with `typeof`. A backend that lacks one skips that step. [backend.mjs](../../workflow/lib/engine/backend.mjs) checks the required methods with `assertBackend`.
- **The invariants.** `list()` throws and never returns a cut-off list. `status()` returns null for a missing agent and throws for any other read error. `create` with the same idempotency key returns the same handle. `create` calls `preConfine` with the worktree directory before the agent starts. `archive` refuses a handle with `external: true`.
- **The factory.** [factory.mjs](../../workflow/lib/engine/backends/factory.mjs) has one `BACKENDS` entry, `paseo`. A second entry needs a `connect` function, a `create` function and a `connectError` function. The factory loads the Paseo SDK on demand.
- **The backends.** [paseo.mjs](../../workflow/lib/engine/backends/paseo.mjs) is the only real backend. [memory.mjs](../../workflow/lib/engine/backends/memory.mjs) is an in-memory fake for tests.
- **The conformance suite.** [backend-conformance.test.mjs](../../test/backend-conformance.test.mjs) runs the rules that types cannot say against each harness in [backend-conformance-helper.mjs](../../test/backend-conformance-helper.mjs). A harness makes a backend over a fake, with no port, socket or network. A new backend adds a harness and must pass every rule.

The suite checks the shape of the backend. It does not check the quality of the optional parts, such as `skillsLoaded`, `usage` and `sessionModeId`. A second backend passes the suite and still gives the engine wrong data there. Step 1 of the order below must add rules for these parts only when the spike shows a gap.

## What Paseo gives APM, and what a standalone version must supply

Each item names the code that depends on Paseo today. The sizes are S (hours), M (days) and L (weeks). They are estimates.

### 1. The host for the board and the engine

**Today.** The board is a Paseo plugin. [paseo-plugin.json](../../paseo-plugin.json) is the manifest. [client/](../../client) is the board UI. [server/](../../server) holds the handlers that the plugin registers. [server/paseo-connection.ts](../../server/paseo-connection.ts) and [server/paseo-connect.mjs](../../server/paseo-connect.mjs) connect the engine and the board to the Paseo daemon. The engine itself runs as a CLI tick. The board reads engine data through the long-lived worker in [workflow/lib/engine/serve.mjs](../../workflow/lib/engine/serve.mjs). That worker reads NDJSON requests and has no Paseo dependency. [shared/transport.mjs](../../shared/transport.mjs) classifies a broken Paseo connection and is used by the launcher and the Paseo backend.

**What a browser build already covers.** Issue #2067 added a browser build of the real board screen. [server/web-board.ts](../../server/web-board.ts) is an HTTP server with RPC, subscription and settings routes. [web/plugin-client.tsx](../../web/plugin-client.tsx) replaces the Paseo client APIs with a thin adapter. The page and its routes are described in [board.md](../board.md). The server still runs inside the Paseo plugin process. The page shows one host and no live Paseo agents.

**What a standalone version must supply.**

- A process that hosts the board server and the engine tick, without the plugin process.
- The settings stores that the plugin SDK gives today (the `apm` and `apm-view` settings).
- A board view of the agents. Today the agent views come from Paseo.

**First approach.** Move the web server out of the plugin process into a CLI command, for example `apm-flow board serve`. Keep the handlers and RPC names. Replace the plugin settings store with a file. Run the engine tick from the same process or from a scheduler.

**Size.** M for the host. L for the agent views.

**Main risk.** The handlers use plugin SDK types and the daemon connection. The work to separate them can be larger than it looks. **Unknown:** the count of handlers that need a live Paseo connection. A search for imports of the plugin SDK and of `paseo-connection.ts` in [server/](../../server) settles it.

### 2. Permission requests from each provider, and the bridge to the broker

**Today.** Paseo holds the permission requests of each agent. The backend reads them as `AgentView.requests` in `agentView`. The engine decides each request with the broker and answers it through `respondToPermission`. See [permissions.mjs](../../workflow/lib/engine/permissions.mjs) (`brokerRequests`) and [broker.mjs](../../workflow/lib/broker.mjs). The broker rules are in [workflow/spec/permissions.md](../../workflow/spec/permissions.md). The provider adapters in [workflow/lib/providers/](../../workflow/lib/providers) compile a role policy into provider settings. [confine.mjs](../../workflow/lib/engine/confine.mjs) writes them before the first turn. Each adapter lists its `capabilities`. For example, Claude has `askChannel: "supported"`. Codex has `paths: "broker-only"`.

**What a standalone version must supply.** A way to see each permission request of a provider session and to answer it. The broker, the policy compiler and the confinement files stay as they are. Only the transport changes.

**First approach.** Use the permission channel that each provider offers for a headless run. For Claude Code, this is a permission-prompt tool or a hook that calls the broker. For other providers, start with the broker-only gap that the adapters already record. Present each request in the `requests` array of the view, so the engine code does not change.

**Size.** L overall. The size is M for the first provider and S to M for each other provider.

**Main risk.** A provider that has no headless channel for permission requests can only run with its own sandbox and a fixed rule set. The broker then cannot decide a new request. **Unknown:** the headless permission channel of each provider. The documentation of each provider CLI and a test run in headless mode settle it.

### 3. Worktree and workspace creation and cleanup

**Today.** `CreateSpec.worktree`, `CreateSpec.project` and `worktreeKey` ask the backend to make the worktree and its workspace before the agent starts. The Paseo backend does this with `api.workspaces.create` in [paseo.mjs](../../workflow/lib/engine/backends/paseo.mjs). It reuses a live workspace with the same worktree key. The optional methods `ensureProject`, `listProjects`, `listWorkspaces`, `archiveWorkspace` and `deleteProject` let the cleanup find and remove what lies inside the paths of an issue ([cleanup.mjs](../../workflow/lib/engine/cleanup.mjs), [checkouts.mjs](../../workflow/lib/engine/checkouts.mjs)). [agent-projects.mjs](../../workflow/lib/engine/agent-projects.mjs) and [server/paseo-workspace.mjs](../../server/paseo-workspace.mjs) make the `<repo>/agents` project. [worktrees.mjs](../../workflow/lib/engine/worktrees.mjs) already finds an existing worktree with plain `git worktree list`, and `mode: "existing"` starts an agent there. [orphans.mjs](../../workflow/lib/orphans.mjs) lists items that APM made and nothing claims. It also asks the Paseo CLI for agents, workspaces and projects.

**What a standalone version must supply.** Git worktree creation (checkout of a branch, a new branch, or a PR) and removal. A record of which worktrees APM made. The projects and workspaces of Paseo have no meaning without Paseo. The backend can return an empty list for them, because the engine skips the step when a method is missing.

**First approach.** The standalone backend runs `git worktree add` and `git worktree remove` itself. It keeps its own small record of worktrees, keyed by the worktree key. It implements `listWorkspaces` and `archiveWorkspace` over that record. It leaves `listProjects` and `deleteProject` out, because the cleanup checks them with `typeof`. `ensureProject` is different. The launcher always sets `project` on the `CreateSpec` ([launcher.mjs](../../workflow/lib/engine/launcher.mjs), `agentProject`). The contract note in [backend.d.mts](../../workflow/lib/engine/backend.d.mts) says that a spec with `project` needs `ensureProject`. [workflow/lib/cli/engine.mjs](../../workflow/lib/cli/engine.mjs) calls `backend.ensureProject` with no `typeof` check, so `apm-flow engine project` fails without it. A standalone backend must therefore either implement `ensureProject` as a no-op that returns a stable id, or change the contract note and that caller together with the launcher. The first choice keeps the contract as it is. The role checkouts of the planner, reviewer and verifier already exist in [checkouts.mjs](../../workflow/lib/engine/checkouts.mjs). Check whether they need the workspace calls.

**Size.** M.

**Main risk.** Data loss. Paseo keeps a worktree that has uncommitted changes when it archives a workspace. A new implementation must keep the same rule. The `worktreeLeftovers` check in [worktrees.mjs](../../workflow/lib/engine/worktrees.mjs) gives the data for it.

### 4. The final turn, turn failures and loaded skills

**Today.** The backend reads these from the Paseo timeline of an agent. `lastTurn` returns the text of the final assistant turn ([paseo.mjs](../../workflow/lib/engine/backends/paseo.mjs), `finalTurn`). `lastFailure` in the view carries the error and the turn id of the newest failed turn. `skillsLoaded` finds skill loads in the timeline (`skillsIn`). It matches a `Skill` tool call for Claude and CodeBuddy, a `read_skill` call for Muse, a read of a `SKILL.md` file for agy, and a shell command for Codex. `forkContext` asks Paseo for a handoff attachment that carries the conversation. The engine takes the agent report from `lastTurn`, so this item is on the critical path.

**What a standalone version must supply.** A reader for the session record of each provider. It must return the same three results: the final turn text with its id and time, the failure of the newest turn, and the skills that a run loaded since a time.

**First approach.** Read the session files that each provider writes (the session or transcript log of its CLI). Alternatively, ask the provider CLI for structured output. For example, a run in a JSON streaming mode gives the final message and the error as events. Write one reader for each provider and test it with recorded sessions as fixtures. Keep `skillsLoaded` optional. The interface already allows null for a provider whose skill loads cannot be seen. `forkContext` can stay absent at first. The engine skips it with `typeof`.

**Size.** L. Each provider needs its own reader. M for the first provider.

**Main risk.** A format that changes with a provider release. A silent change makes `lastTurn` return null and the engine cannot find the report. **Unknown:** the session file format and location of each provider, and whether each one keeps stable turn ids. A look at a real session file of each provider, and its release notes, settle it.

### 5. Provider usage and quota data

**Today.** `usage()` in the Paseo backend asks the daemon for usage reports. `usageFromReports` turns them into the shape that [quota.mjs](../../workflow/lib/engine/quota.mjs) reads. For a provider that Paseo reports no measured window for, the backend runs a CLI probe (`usageProbe` of the adapter, for example `muse usage --json`, read by `usageFromMuseCli` and `cliUsageRunner`). The engine writes the result to `usage.json`. The keys of that file must not change.

**What a standalone version must supply.** The usage windows of each provider: an id, a label, the percent used and the reset time. A source for each provider.

**First approach.** Reuse the CLI probe path. `usageProbe` already gives a command and arguments. A standalone backend can support more providers the same way. A provider with no source reports unknown usage. The engine already treats unknown usage as available and never as zero.

**Size.** M. S for a provider whose CLI prints windows as JSON.

**Main risk.** A number that is too high pauses work without need. A number that is too low or too old lets work run past a provider limit. **Unknown:** whether each provider has a stable way to read its usage windows, and whether that way needs a login or token. The documentation and CLI help of each provider settle it. A check of the account types (subscription or API key) is also needed.

### 6. Provider and mode ids

**Today.** APM words (tiers, efforts, permission modes) map to Paseo ids in several places.

- `toPaseo` in [models.mjs](../../workflow/lib/engine/models.mjs) maps a provider, model and effort to Paseo ids through `paseoModel` of each adapter.
- `modes.paseo` of each adapter, `paseoModeAlias` and `pickMode` map an APM mode word to a Paseo mode id.
- `sessionModeId(target, mode)` of the backend maps an APM permission mode on a provider target to the mode id that the backend expects. The engine compares that id with `AgentView.modeId`. `setMode(handle, modeId)` changes the mode of a live agent.
- `paseoId` of each adapter, [provider-of.mjs](../../shared/provider-of.mjs) and `PROVIDER_ALIASES` map provider names such as `antigravity` to `agy`.

**What a standalone version must supply.** A map from the APM words to the flags or settings of each provider CLI. The `modes.cli` and `modes.flag` fields of the adapters already hold this for the headless command, for example `--permission-mode` for Claude. The backend then needs no Paseo ids.

**First approach.** Let the standalone backend use the `modes.cli` and `modes.flag` fields. Keep `paseoId` as the stable provider id. The name is then historical. Do not rename it in this effort. A backend can implement `sessionModeId` and `setMode`, or leave them out. Without `setMode`, the engine replaces the session instead of switching its mode.

**Size.** S.

**Main risk.** A mode that skips every permission request. The engine never switches an agent into a bypass mode (`BYPASS_MODES`). A new mapping must keep this rule and must have a test for it.

### 7. Other dependencies that a read of the code found

- **Agent identity and titles.** `rename` and the labels `apm.repo`, `apm.run` and the others let the board and the reconcile find agents. A standalone backend must store the labels itself and make `list({ labels })` read them. `list` must throw, not return a short list, when its store is unreadable. This is the main state of a subprocess backend. **Unknown:** whether a plain file store is enough when two engine processes run at the same time. A test with two processes settles it.
- **Process control.** `cancel`, `send` and `reload` ask Paseo to stop a turn, to add a message and to restart a session. A subprocess backend must start, signal and wait for provider processes. `send` to a finished headless run needs a resume of the provider session. **Unknown:** which providers can resume a session from the command line, and which keep the session id stable. The help text of each CLI settles it.
- **Notifications and identity.** [notify.mjs](../../workflow/lib/notify.mjs) runs a configured notification command. Its report job also runs `paseo plugin reload apm` when the engine looks stalled (`paseoReload`), and that call fails without Paseo. [identity.mjs](../../workflow/lib/identity.mjs) and the wrappers in [workflow/identity/](../../workflow/identity) put a GitHub App token into `gh` and `git` for an agent session. They depend on Paseo in three ways. `isEngineRun` and `blockedWorker` detect an engine run only through `PASEO_AGENT_ID`. Without that variable, a worker is no longer stopped from setting `Blocked`. `paseoProviders` runs `paseo provider ls --json`. `updatePaseoConfigWrapper` writes the Paseo config file, and the same file reads the Paseo launch script to find the PATH of the daemon. A standalone backend must set its own agent id variable, and these two files must read it. S to M.
- **Setup and doctor.** `apm-flow doctor` and `apm-flow setup` check the Paseo daemon and the plugin ([doctor.mjs](../../workflow/lib/doctor.mjs)). A standalone version needs its own checks and must stop requiring Paseo. S.
- **Session MCP servers and preapproved tools.** The engine sends two create options: `mcpServers` and `preapproved`. `CreateSpec` in [backend.d.mts](../../workflow/lib/engine/backend.d.mts) declares both. The Paseo backend passes them to Paseo as `config.mcpServers` and `config.toolPolicy.preapproved`. `sessionMcp` in the provider adapters ([workflow/lib/providers](../../workflow/lib/providers)) records whether Paseo applies `mcpServers` for a provider. It is a fact about Paseo, not about the provider alone. A second backend must apply or refuse both options itself. A backend must not drop them without a sign. The shared conformance rules check only that a backend keeps them. A rule for a backend that refuses with an error waits for the first such backend. The #2002 rule stays: no capabilities object is added to the backend. S.
- **Supervisor session.** The supervisor runs as a live agent ([supervisor-agent.mjs](../../workflow/lib/engine/supervisor-agent.mjs)) with a primary-project workspace (`primaryProject` in the spec). It needs a long-lived, interactive session. A headless run per message may not fit. M.

## Order of steps

1. **Spike: one subprocess backend for one provider.** Write `backends/subprocess.mjs` for Claude Code. Add its harness to [backend-conformance-helper.mjs](../../test/backend-conformance-helper.mjs). The backend must pass [backend-conformance.test.mjs](../../test/backend-conformance.test.mjs) with a fake process runner, so the tests start no process, port or network. It covers `create` (with `preConfine` before start), `list`, `status`, `lastTurn`, `send`, `respondToPermission` and `archive`. It keeps its agent records in a file store. The spike recommends Claude Code, for three reasons that the code shows. Its adapter reports every capability as `supported`. It writes local settings into the worktree that the provider itself reads ([confine.mjs](../../workflow/lib/engine/confine.mjs)). Its skill loads are `observableSkills`. The spike also answers the **Unknown** facts of items 2 and 4 for this one provider. It unblocks every later step, because it shows which parts of the contract are enough for a process backend.
2. **Reports and failures from session data (item 4).** Add the final-turn and failure readers for the spike provider. Test them with recorded session files. This unblocks a real engine tick on one provider.
3. **Worktrees and cleanup (item 3).** Add `git worktree` creation and the cleanup methods to the spike backend, with the uncommitted-change rule. This unblocks the whole implementer path.
4. **Permission bridge (item 2).** Connect the permission channel of the spike provider to `requests` and `respondToPermission`. This unblocks the broker for a run without Paseo.
5. **Provider and mode ids, and usage (items 6 and 5).** Map the modes and the usage windows of the spike provider. This unblocks quota pauses and admission.
6. **A factory entry and a start path.** Add the backend to `BACKENDS` in [factory.mjs](../../workflow/lib/engine/backends/factory.mjs), with a way to choose it. Run the engine tick end to end on one provider. This is the first moment that APM runs an issue without Paseo.
7. **The host (item 1).** Move the board server and the engine tick into one standalone process. Replace the plugin settings store.
8. **More providers.** Repeat steps 2, 4 and 5 for each other provider, easiest first.
9. **The supervisor session (item 7).** Decide whether a headless run per message is enough. Do this last, because it needs a long-lived session.

A second backend now exists after step 1. If steps 2 to 4 show that the engine needs a capabilities object or session metadata, that is the point at which to add it, and not before.

## Gas City runtime layer

Gas City is an open-source platform that runs teams of coding agents. The public repository is `gastownhall/gascity`. This part is based on these pages, read on the date of this exploration:

- the README of the repository,
- `engdocs/architecture/session.md` (its own header says it was last verified against code on 2026-05-16),
- `internal/runtime/runtime.go` (read in part),
- `docs.gascity.com`, the page "How Gas City works".

The runtime layer is the `runtime.Provider` contract. Its backends include tmux, subprocess, exec, k8s and acp. The method list is in the source. **Unknown:** the exact signatures of `Start`, `Stop` and any health method, because the page was cut before them. The full file `internal/runtime/runtime.go` settles it. The documents on the health patrol, on messaging and on the herdr and acp providers were not read. A read of `engdocs/architecture/health-patrol.md` and `engdocs/architecture/messaging.md` settles them.

| Idea in Gas City | APM takes it? | Reason |
|---|---|---|
| One provider contract that every backend implements | Takes it (already done) | APM has this contract in [backend.d.mts](../../workflow/lib/engine/backend.d.mts) and a suite to check it. |
| A subprocess provider next to the interactive one | Takes it | It is the shape of the spike in step 1. It needs no terminal host. |
| Idempotent `Stop` | Takes it | APM already requires an idempotent `dispose`, and a retried `archive` must be safe. Add the same rule to the new backend. |
| Adoption of live sessions after an orchestrator restart | Takes it, as APM already does | The reconcile in `list({ runs })` finds live agents again. A subprocess backend must keep its store so that it can do this. |
| Typed errors for a busy or missing session | Takes the part it needs | APM already uses the code `EXTERNAL` and the null from `status()`. It adds another code only when a second backend needs one. |
| Runtime-owned metadata set and read per session (`SetMeta`, `GetMeta`) | Does not take it | The epic forbids mutable session metadata until a second backend needs it. Labels set at `create` are enough today. |
| Config fingerprint and drift detection (`ConfigFingerprint`) | Does not take it | The epic forbids a config fingerprint. APM replaces a session or switches its mode when a role policy changes. |
| tmux, k8s and herdr providers and the auto and hybrid routing layers | Does not take them | The epic forbids a routing backend. APM has no case that needs more than one backend per run. |
| Interaction provider (`Pending` and `Respond` for blocking prompts) | Does not take it as a new interface | APM already has `requests` and `respondToPermission`. The new part is the transport in item 2. |
| Nudge delivery with its error sentinels, and the health patrol | Not decided | **Unknown:** the pages for these were not read. APM has `send` with a `messageId` and `hasMessage` for retry safety. Read the two documents named above first. |
| Pools with `min_active_sessions` and `max_active_sessions` | Does not take them | The engine already limits work with its own `capacity` setting and its admission rules. |
