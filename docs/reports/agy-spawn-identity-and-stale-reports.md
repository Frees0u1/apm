# Spawned `agy` workers, bot-identity minting, and stale `report parse` matches

Issue #107 (and follow-up comment `#7435142660`) investigates two related failures observed while landing PR #77 (issue #64) with spawned `agy:gemini` workers (`a5965e01` and `931db92e`):

1. Why spawned `agy:gemini` workers exited without posting an `apm:report` comment to GitHub, and how bot-identity token minting, `agy-settings.json`, quota handling, and `agy`'s sandbox affect spawned `agy` workers.
2. Why `apm-flow report parse` matched an earlier stale report (`#7434859811`) from a previous `claude` lander run instead of failing with a missing report for the new worker.
3. What concrete, prioritized fixes (with trade-offs) should be implemented.

---

## Conclusions

1. **The two spawned `agy:gemini` landers failed for two completely different reasons — neither was a symlink bug from the `Frees0u1/paseo-apm` -> `Frees0u1/apm` rename:**
   - **Worker `a5965e01` (08:33–08:35Z, ~2.5 min) hit a silent fail-open bug in `apm-flow identity token --optional`.** The globally installed wrapper (`0.5.20`) ran `loadConfig(root)` inside a bare `try { ... } catch { return; }` (`bin/apm-flow.mjs:1436-1445`). Because PR #77's worktree added the new `verdict` label group to `.github/apm.example.yml`, `0.5.20`'s validator threw, `--optional` swallowed the error and exited `0` with empty stdout, and `workflow/identity/bin/gh` left `GH_TOKEN` unset — silently falling back to the human `Frees0u1` login. `a5965e01` caught this during preflight (`gh api user -q .login` printed `Frees0u1`), intentionally refused to post `apm-flow report post` under the human account, and exited with its `needs-user` report only in its local log.
   - **Worker `931db92e` (08:43–08:44Z) died immediately on `agy` HTTP 429 `RESOURCE_EXHAUSTED`** ("Individual quota reached... Resets in 1h57m34s"). `apm-flow spawn` skips `selectProvider()` and quota checks whenever `--provider` is passed explicitly (`workflow/lib/spawn.mjs:72-85`), and unlike `apm-flow dispatch`, never inspects detached worker logs to record a runtime cooldown in `dispatch.json`.
2. **`apm-flow report parse` matched the stale report (`#7434859811`) because it ignores `--role`, `--agent`, and the agent's start timestamp (`since`).** When reading from GitHub (`bin/apm-flow.mjs:704-714`), `report parse` calls `latestReport(items, config)` (`workflow/lib/report.mjs:142-143`), which returns the newest trusted `<!-- apm:report -->` comment *ever* posted on the issue or its PRs. Even though `workflow/lib/ledger.mjs:43-56` (`reportedSince`) already filters by `Date.parse(i.at) >= since - 1000` and `r.role === agent.role`, `report parse` does neither. As a result, when both `a5965e01` and `931db92e` exited without posting, `report parse` re-read the earlier `claude` lander `b259ec4b`'s report from 08:24:15Z.
3. **Three systemic `agy` worker environment gaps were also confirmed live during this investigation (in spawned `agy:gemini` worker `cfdea9eb`):**
   - **`agy`'s standard sandbox blocks external config/state paths with `EPERM`:** `~/.config/gh/config.yml`, `~/.config/apm/app/<owner>-<repo>/{client-id,app.pem}`, `~/.cache/apm/app/<owner>-<repo>.json`, and `~/.local/state/apm/<owner>-<repo>/logs` are outside the worktree. Any `gh`, `git` network, or `apm-flow doctor` call run inside `agy`'s standard sandbox fails until run unsandboxed (`BypassSandbox: true`).
   - **`agy-settings.json` omits `apm-flow issue-state` and `apm-flow merge-lock`:** Both `.github/apm/agy-settings.json` and `workflow/templates/agy-settings.json` allow `apm-flow pr-label`, `apm-flow report post`, and `apm-flow review plan`, but omit `apm-flow issue-state` (needed by `write`) and `apm-flow merge-lock` (needed by `land`).
   - **`--mode auto` account warning:** Every spawned `agy` worker logs `warning: --mode auto is not available for this account; continuing in the default mode.` when `dispatch.permissionMode: auto` is set on an account without auto mode.
4. **Bot-identity verification lacks a single canonical self-test and fails open on config skew.** There is no `apm-flow identity check` command allowed in `agy-settings.json`'s `read` group; `gh api user -q .login` is an indirect negative test (403 for App tokens) and is rejected by `agy-settings.json`'s read-only regex; and `doctor`'s `identity.wrappers` check (`path.dirname(ghPath) === WRAPPER_DIR`) false-fails when a dev/worktree CLI runs with the globally installed wrapper.

---

## Evidence

### 1. Timeline of PR #77 (issue #64) land attempts

All logs were inspected in `~/.local/state/apm/Frees0u1-apm/logs/` (symlinked to `Frees0u1-paseo-apm/logs/`):

| Time (UTC) | Worker ID | Provider | Log file | What actually happened | Posted to GitHub? |
|---|---|---|---|---|---|
| `08:23:21Z` | `b259ec4b` | `claude` | `spawn-issue-64-land-b259ec4b-2026-12-05T08-23-21-889Z.log` | `which gh` hit installed `0.5.20` wrapper, which got empty token on PR #77's config; `gh api /installation/repositories` returned HTTP 403; worker stopped with `needs-user`. | Yes (`#7434859811` at `08:24:15Z`, posted as `Frees0u1`) |
| `08:33:08Z` | `a5965e01` | `agy:gemini` | `spawn-issue-64-land-a5965e01-2026-12-05T08-33-08-097Z.log` | Same `0.5.20` `identity token --optional` empty-token fallback -> `gh api user -q .login` printed `Frees0u1`. Worker refused to write to GitHub as `Frees0u1` and printed `apm-report` only to log. | **No** |
| `08:43:19Z` | `931db92e` | `agy:gemini` | `spawn-issue-64-land-931db92e-2026-12-05T08-43-19-783Z.log` | Exited immediately with `AGY_ERROR: RESOURCE_EXHAUSTED (code 429): Individual quota reached... Resets in 1h57m34s.` | **No** |
| `09:01:00Z` | (later lander) | — | — | Merged PR #77 (`6c314e6`), upgraded `apm-flow` to `0.5.22-6c314e6`, posted `#7435325737` as `apm-bot-frees0u1[bot]`. | Yes (`#7435325737`) |

Key excerpt from `spawn-issue-64-land-a5965e01-2026-12-05T08-33-08-097Z.log`:
```text
warning: --mode auto is not available for this account; continuing in the default mode.
Stopped immediately during the mandatory bot-identity check. No GitHub writes or repository/state changes were made (including no `apm-flow report post`, to avoid writing to GitHub as `Frees0u1`).
...
- Line 10 of gh runs `APM_IDENTITY=human node "$self/../../../bin/apm-flow.mjs" identity token --optional`.
- In this worktree, `apm-flow identity token --optional` (installed `0.5.20`) exits `0` with empty output (because `0.5.20` rejects PR #77's `.github/apm.example.yml` `Verdict` label group and `--optional` swallows the config error).
```

Entire contents of `spawn-issue-64-land-931db92e-2026-12-05T08-43-19-783Z.log`:
```text
warning: --mode auto is not available for this account; continuing in the default mode.
error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h57m34s.
AGY_ERROR: {"short_error":"RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h57m34s.","status":"RESOURCE_EXHAUSTED","error_code":429,"code_kind":"http","retryable":true,"error_id":"7b45cfc5-8ef4-46b9-9d9a-6125fe22ad05-17"}
```

### 2. Root cause in `identity token --optional` and the `gh`/`git` wrappers

In `workflow/identity/bin/gh` (lines 8–16) and `workflow/identity/bin/git` (lines 8–26):
```sh
if [ "$APM_IDENTITY" != "human" ] && { [ "$APM_IDENTITY" = "app" ] || [ -n "$APM_ROLE$ANTIGRAVITY_AGENT$CLAUDECODE$CODEX_THREAD_ID$CODEX_SANDBOX$CODEX_CI$PASEO_AGENT_ID" ]; }; then
  tok=$(APM_IDENTITY=human node "$self/../../../bin/apm-flow.mjs" identity token --optional) || exit 1
  if [ -n "$tok" ]; then
    GH_TOKEN=$tok
    export GH_TOKEN
  fi
fi
exec "$real" "$@"
```

In `bin/apm-flow.mjs` (lines 1435–1448):
```js
if (sub === "token") {
  if (flag("--optional")) {
    let root;
    try {
      root = repoRoot();
      const cfg = loadConfig(root);
      if (cfg.identity !== "app") return;
    } catch {
      return;
    }
    return process.stdout.write(await token(repoSlug(root)));
  }
  return process.stdout.write(await token(repoSlug(repoRoot())));
}
```

Why this failed in the worktree while passing in the overseer shell:
- The overseer ran in the primary checkout (`main`, before PR #77 merged), where `.github/apm.example.yml` did not yet contain `group: verdict`. `0.5.20`'s `loadConfig(root)` succeeded there, so `apm-flow doctor` and `apm-flow identity token --optional` both passed.
- Spawned workers ran in `.worktrees/issue-64`, whose `.github/apm.example.yml` contained `group: verdict`. `0.5.20`'s `loadConfig(root)` threw a schema validation error, which `catch { return; }` silently swallowed, returning exit code `0` and empty stdout.
- Because `tok` was empty and exit code was `0`, `workflow/identity/bin/gh` did not trigger `|| exit 1` and silently fell through to `exec "$real" "$@"` with the human `Frees0u1` keyring credentials — **even though `workerEnv(true)` (`workflow/lib/dispatch.mjs:430-433`) had explicitly set `APM_IDENTITY=app`**.
- Notably, actual key/network errors inside `token(repoSlug(root))` are *outside* the `try/catch` and already fail closed (`exit 1`). Only `repoRoot()` and `loadConfig(root)` are swallowed.

### 3. Root cause in `apm-flow spawn` quota/cooldown handling

In `workflow/lib/spawn.mjs` (lines 71–85):
```js
let name = providerName;
if (!name) {
  picked = selectProvider(config, dir, role);
  ...
  name = picked.provider;
}
```
- When the overseer calls `apm-flow spawn --provider agy:gemini ...`, `selectProvider()` and `evaluateQuotaGate()` are completely bypassed.
- `startDetached()` (`workflow/lib/spawn.mjs:35-49`) unrefs the child process and returns immediately. Unlike `workflow/lib/dispatch.mjs:554-567`, nothing inspects the detached worker's log on exit for `isRateLimited(output)` or writes `providerCooldowns` to `dispatch.json`.

### 4. Root cause in `apm-flow report parse` stale report matching

In `bin/apm-flow.mjs` (lines 697–736):
```js
  const role = option("--role");
  const agent = option("--agent");
  const provider = option("--provider");
  ...
  if (target) {
    const { config, gh } = ctx();
    let items = gh.issueItems(Number(target));
    if (issue) {
      const prs = gh.json("pr", "list", "--head", `${config.branchPrefix}${issue}`, "--state", "all", "--json", "number") || [];
      for (const p of prs) items = items.concat(gh.issueItems(p.number));
    }
    text = envelope.latestReport(items, config);
  } else text = readStdin();
  const { report: r, errors } = envelope.extractReport(text, { lenient: true });
```
And `workflow/lib/report.mjs` (lines 142–143):
```js
export const latestReport = (items, config) =>
  items.filter((i) => trustedReport(i, config)).sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0)).at(-1)?.body ?? "";
```

Three compounding defects:
1. **No time floor:** `report parse` does not read the running line's `since` timestamp from `agents.md` (nor accept a `--since <iso>` flag), so any historical `<!-- apm:report -->` comment from an earlier run satisfies it.
2. **No role filter:** `latestReport()` does not filter by `--role`. When `r` is found, `const who = r?.role ?? role` (`bin/apm-flow.mjs:725`) even overrides `--role` with whatever role the stale report had.
3. **Inconsistency with `watch` / `ledger`:** `workflow/lib/ledger.mjs:43-56` (`reportedSince`) already filters by `Date.parse(i.at) >= since - 1000` and `x.r.role === agent.role`, and `workflow/lib/dispatch.mjs:618` filters by `i.at >= started`. Because `watch` woke on `pid <n> gone` (not `report posted`), it printed `apm-flow report parse --issue 64 --record --role lander --agent a5965e01 --provider agy:gemini` (`workflow/lib/report.mjs:191-192`), which then silently matched `b259ec4b`'s 08:24:15Z report `#7434859811`.

### 5. Live verification of `agy` worker sandbox, symlinks, and `agy-settings.json`

Commands run inside this spawned `agy:gemini` worker (`cfdea9eb`, worktree `.worktrees/issue-107`):

- **Symlinks after repo rename (`Frees0u1/paseo-apm` -> `Frees0u1/apm`):**
  ```sh
  ls -la ~/.config/apm/app ~/.local/state/apm
  # ~/.config/apm/app/Frees0u1-apm -> Frees0u1-paseo-apm
  # ~/.local/state/apm/Frees0u1-apm -> Frees0u1-paseo-apm
  ```
  `agysettings.mjs:127` calls `realPath(stateDir(root))`, resolving the symlink cleanly (`lander-527aff91.json:6` contains `read_file(/Users/.../.local/state/apm/Frees0u1-paseo-apm)`). `identity.mjs` reads keys through `fs.readFileSync`, which follows symlinks. Symlinks did **not** break token minting.
- **Standard sandbox (`BypassSandbox: false`) vs unsandboxed (`BypassSandbox: true`):**
  - Sandboxed `gh issue view 107 --comments`: failed with `open /Users/.../.config/gh/config.yml: operation not permitted`.
  - Sandboxed `apm-flow doctor --offline`: failed 5 checks (`gh` not found / blocked, `identity.keys` missing/unreadable, `skills.claude` EPERM, `agy.settings` EPERM on `~/.local/state/apm/Frees0u1-apm/logs`, `review.claude` not callable).
  - Sandboxed `git add` in the linked worktree: failed with `Unable to create '.../.git/worktrees/issue-107/index.lock': Operation not permitted` because linked worktree metadata lives under the primary checkout's `.git/worktrees/` directory outside the worktree root.
  - Sandboxed `npm test`: 2 of 380 tests failed with `EPERM` (`test/workflow-mergelock.test.mjs` accessing `~/.local/state/apm` and `test/workflow-devversion.test.mjs` packing a tarball); unsandboxed `npm test` passed 380/380.
  - Unsandboxed `apm-flow doctor --offline`: exited `0`, all 22 checks passed, including `identity.wrappers` (`bot active in this agent session`) and `identity.keys`.
  - Unsandboxed `gh api -X POST repos/Frees0u1/apm/issues/107/comments`: succeeded and posted as `apm-bot-frees0u1[bot]`.
- **`agy-settings.json` command gaps:** Both `.github/apm/agy-settings.json` and `workflow/templates/agy-settings.json` omit `command(apm-flow issue-state)` (used in `write` by implementers/landers) and `command(apm-flow merge-lock)` (used in `land` by landers).
- **`doctor` `identity.wrappers` false failure in dev/worktree CLIs:** `workflow/lib/doctor.mjs:177` checks `path.dirname(ghPath) === WRAPPER_DIR`. When a worker runs `node bin/apm-flow.mjs doctor` from a worktree while `PATH` uses the globally installed wrapper, `WRAPPER_DIR` points to the worktree and `doctor` false-fails `identity.wrappers` (observed in `b259ec4b`'s log), even though `workflow/lib/identity.mjs:13` already defines `isWrapperDir(d)` to recognize any `workflow/identity/bin` wrapper.

---

## Prioritized Options and Trade-offs

### Priority 1 (P0): Prevent `apm-flow report parse` from matching stale reports

| Option | Design | Trade-offs |
|---|---|---|
| **A (Recommended): Ledger-backed time floor + role filter + optional `--since`** | In `report parse --issue/--pr`: (1) when `--record` is set (or `--since` is passed), look up the matching `running` line in `agents.md` (matching `ref`, `--role`, and `--agent` if given) and require `Date.parse(i.at) >= since - 1000`; (2) when `--role` is given, filter candidates to reports with `r.role === role` (never let `r.role` overwrite `--role`); (3) include `--since <iso>` in `parseCommandFor()` (`report.mjs:191`) so the exact floor is explicit even if `agents.md` is edited concurrently; (4) unify with `reportedSince()` in `ledger.mjs`. | **Pros:** Zero protocol/schema breakage; works immediately with all existing skills and providers; directly prevents stale-report hijacking across roles and runs. **Cons:** Relies on 1-second clock tolerance when two same-role agents finish within the same second (rare in practice). |
| **B: Add `agent` / `runId` correlation field to `apm-report` envelope** | Add an optional `agent` field to the JSON envelope (or `<!-- apm:report agent=<id> -->` marker) and match strictly on `--agent`. | **Pros:** Exact 1:1 run correlation, immune to clock skew. **Cons:** Requires schema bump (`report.schema.json`), skill updates across all providers, and breaks backwards compatibility if an agent forgets the id. Best treated as a future enhancement on top of Option A, not a substitute. |

### Priority 2 (P0): Make bot-identity token minting fail-closed and resilient to config version skew

| Option | Design | Trade-offs |
|---|---|---|
| **A (Recommended): Decouple `identity token` from full config validation + fail closed when `APM_IDENTITY=app`** | (1) In `workflow/identity/bin/gh` and `git`: when `APM_IDENTITY=app` is explicitly set (all spawned/dispatched workers), call `apm-flow identity token` (without `--optional`, which already exists at `bin/apm-flow.mjs:1447` and exits non-zero on failure) so any error **never** falls back to human `gh` credentials. (2) In `bin/apm-flow.mjs` (`identity token --optional`): read only the `identity` key from `.github/apm.yml` / `.github/apm.example.yml` via raw YAML (`readYaml` + `overlay`) instead of full `loadConfig()` schema validation, and distinguish "not in a repo / no config / `identity: human`" (exit `0` empty) from "malformed config or key/network failure" (exit `1` with stderr message). | **Pros:** Completely eliminates version-skew silent fallback during kit upgrades (like PR #77); guarantees workers with `APM_IDENTITY=app` fail closed instead of leaking human writes; zero change to human shells (`APM_IDENTITY` unset or `human`). **Cons:** Requires a tiny lightweight YAML reader path in `config.mjs` (or `identity.mjs`) alongside `loadConfig()`. |
| **B: Prepend worktree `workflow/identity/bin` to `PATH` in `workerEnv`** | Have `workerEnv()` prefer `<cwd>/workflow/identity/bin` when present. | **Pros:** Always uses the branch's own CLI. **Cons:** Only works in the `apm` repo itself (not user repos that install `apm-flow` globally), and could execute unreviewed branch code during `implement`/`revise` runs. Not recommended as the primary fix. |

### Priority 3 (P1): Add a canonical bot-identity self-test (`apm-flow identity check`) and fix `doctor`

| Option | Design | Trade-offs |
|---|---|---|
| **A (Recommended): Add `apm-flow identity check` (and allow it in `agy-settings.json` `read`)** | Add `apm-flow identity check [--json]` that: (1) checks `which gh` against `isWrapperDir(path.dirname(ghPath))` (also update `doctor.mjs:177` to use `isWrapperDir` instead of exact `WRAPPER_DIR` equality); (2) verifies `identity: app` token minting works; (3) runs a single canonical GitHub check through the active `gh` wrapper (`GET /installation/repositories?per_page=1` or `GET /repos/{owner}/{repo}` asserting `permissions == null` + HTTP 200) and fails closed if `gh` authenticates as a human user. Add `command(apm-flow identity check)` to `agy-settings.json` `read` group. | **Pros:** Gives every skill/worker and `doctor` one authoritative, fast, read-only check that works inside `agy-settings.json` without needing `--jq` or negative 403 heuristics on `gh api user`. **Cons:** Adds one subcommand (requires README, spec, and CHANGELOG updates). |
| **B: Keep using `gh api /installation/repositories` in skills** | Allow `gh api /installation/repositories` in `agy-settings.json` `read` regex and document it. | **Pros:** No new CLI subcommand. **Cons:** Still leaks raw `gh` heuristics into prompts/skills and does not fix `doctor`'s `WRAPPER_DIR` false failure in worktrees. |

### Priority 4 (P1): Fix `apm-flow spawn` quota/429 handling and `agy` settings gaps

| Option | Design | Trade-offs |
|---|---|---|
| **A (Recommended): Quota pre-check / cooldown awareness in `spawn` + missing `agy-settings.json` rules + log-based 429 detection** | (1) In `apm-flow spawn`: even when `--provider` is passed, check `providerQuotaStatus()` (warn or fail fast on active cooldown unless `--force` is passed). (2) When `endedAgents()` detects `pid <n> gone` without a GitHub report, optionally inspect the worker's `spawn-*.log` (or let `report parse` inspect `--log` / state log) for `isRateLimited()` and record `providerCooldowns` in `dispatch.json` so subsequent spawns automatically fall back to `agy:claude-gpt` or `claude`. (3) Add `command(apm-flow issue-state)` to `write` and `command(apm-flow merge-lock)` to `land` in both `workflow/templates/agy-settings.json` and `.github/apm/agy-settings.json`. (4) Document `agy` sandbox interaction with `~/.config/apm/app` and `~/.config/gh` in `docs/` / `README.md` (and consider warning in `doctor` when `dispatch.permissionMode: auto` is paired with an `agy` account that rejects `--mode auto`). | **Pros:** Closes the exact blind spot that caused `931db92e` to die silently on 429 and prevents `agy` workers from stalling on `issue-state` / `merge-lock`. **Cons:** Recording cooldowns from `spawn` logs touches `dispatch.json` from `watch` or `report parse` (must reuse `saveState` / mutex discipline). |
| **B: Leave `spawn` unmanaged and rely on manual `--provider` switching** | Keep `spawn` thin and only fix `report parse` so missing reports surface as `invalid -> resend` / `stuck`. | **Pros:** Minimal code change. **Cons:** Overseer wastes 2–3 minutes spawning dead 429 workers repeatedly without triggering automatic fallback or cooldown tracking. |

---

## Follow-up Slices

1. **`report parse`: filter by `--since` (from `agents.md`) and `--role` so stale reports never match**
   - **Priority:** `Priority:P0`
   - **Size:** `Size:S`
   - **Scope:** Update `bin/apm-flow.mjs` (`reportCommand`), `workflow/lib/report.mjs` (`latestReport`, `parseCommandFor`), and `workflow/spec/report.md` + `README.md` + tests so `report parse --issue/--pr` enforces the running agent's start timestamp and `--role`, returning missing/invalid when the new agent posted nothing.

2. **`identity`: fail closed when `APM_IDENTITY=app` and decouple `identity token --optional` from full config validation**
   - **Priority:** `Priority:P0`
   - **Size:** `Size:S`
   - **Scope:** Update `workflow/identity/bin/{gh,git}` to omit `--optional` (fail closed) when `APM_IDENTITY=app`; update `bin/apm-flow.mjs` (`identity token --optional`) to read only the `identity` setting without full schema validation so config version skew never causes silent human fallback; update `workflow/lib/doctor.mjs` (`identity.wrappers`) to use `isWrapperDir`; add unit tests.

3. **`identity check`: canonical bot-identity self-test + `agy-settings.json` rules**
   - **Priority:** `Priority:P1`
   - **Size:** `Size:S`
   - **Scope:** Add `apm-flow identity check [--json]`; add `command(apm-flow identity check)` to `read`, `command(apm-flow issue-state)` to `write`, and `command(apm-flow merge-lock)` to `land` in `workflow/templates/agy-settings.json` and `.github/apm/agy-settings.json`; document `agy` sandbox requirements for `~/.config/apm/app` and `~/.config/gh` in `README.md` and `workflow/spec/`.

4. **`spawn`: quota/cooldown pre-check and detached 429 cooldown recording**
   - **Priority:** `Priority:P1`
   - **Size:** `Size:M`
   - **Scope:** Honor active `providerCooldowns` in `apm-flow spawn` even when `--provider` is specified (add `--force` to override), and detect `isRateLimited()` in exited `spawn-*.log` files when a worker dies without a report so `dispatch.json` cooldowns and provider fallback engage automatically.
