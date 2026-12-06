# Host-side credential isolation or token broker for GitHub App private keys

Issue #118 (created from the maintainer decision on #107, comment `#7437498599`) explores how sandboxed worker agents can obtain short-lived GitHub App installation tokens **without ever having direct filesystem access to the long-lived private key** (`app.pem`). The maintainer's decision stated: "Do not disable sandboxing globally or expose GitHub App private keys directly to workers as the default solution," and "Distinguish command authorization from filesystem access authorization." This report is research only — no implementation.

It covers the four questions in the issue: broker/IPC mechanisms, token refresh for long-running workers, sandbox interaction across providers, and the backward-compatible migration path from the current `~/.config/apm/app/<slug>/` layout.

---

## Conclusions

1. **The private key is readable by every process the user runs, and minting is a library call that reads it from disk.** `token()` in `workflow/lib/identity.mjs:183-196` reads `<home>/.config/apm/app/<slug>/app.pem` and `client-id` straight from the filesystem every time the cached token is stale. The `gh`/`git` wrappers (`workflow/identity/bin/gh`, `workflow/identity/bin/git`) call `apm-flow identity token` (`bin/apm-flow.mjs:1547-1583`) on every network operation, so the key path is reachable by any worker that can read that directory. Fail-closed (#114) stopped *silent fallback to the human login*; it did not stop a worker from reading the key and minting its own tokens. `doctor` only warns when `app.pem` is world-readable (`identity.keys.mode`, `workflow/lib/doctor.mjs:396`) — same-user reads are the design.

2. **A per-run scoped token file, minted by the overseer/dispatcher (which already runs unsandboxed), is the smallest change that stops workers *minting* with the key, ships in one slice, and is backward compatible.** The overseer's `workerEnv(true)` (`workflow/lib/dispatch.mjs:449-457`) already sets `APM_IDENTITY=app` and controls the worker's PATH and environment. Adding one env var (`APM_TOKEN_FILE`) that points at a mode-600 file holding a fresh installation token lets the wrappers read a token instead of minting one. The key path never appears in the worker's environment, and sandboxed providers (`agy`, `codex`) cannot read `appDir()` at all. For `claude`/`codebuddy` (`acceptEdits`, no hard filesystem jail), the key is still on a readable path until Phase 2 moves it to a broker/keychain, or the repository denies the path in `permissions` — but the worker no longer needs to read it for minting, and Phase 3's `identityBroker: required` can refuse the fallback. The wrapper falls back to local minting only when the var is unset (human shells, old installs).

3. **A Unix domain socket (UDS) broker daemon is the durable endpoint for refresh and centralized key management, and should follow the token file as Phase 2 — not replace it.** The broker holds the key (or reads it from an OS keychain), listens on a socket, and mints or returns a cached token per request. Because the wrapper already calls `apm-flow identity token` on every `gh`/`git` network operation, pointing that call at the broker (instead of the library) is a one-line indirection. The socket exposes only short-lived tokens, so a sandbox that allows the socket path does not expose the key. The daemon is opt-in: without it, the token file (Phase 1) or local minting (legacy) still work.

4. **Token refresh for workers that outlive the 1-hour installation token TTL is solved differently by each option, and the broker is strictly better.** Installation tokens expire in 1 hour (`identity.mjs:164-178`); `dispatch.timeoutMinutes` defaults to 240 (`workflow/lib/config.mjs:53`). The token file needs a separate refresher (the overseer's `watch` already monitors workers and can rewrite the file before expiry). The broker refreshes proactively and always returns a fresh token, so the wrapper's per-call model needs no change. Per-call local minting (the current design) also refreshes implicitly but requires the key on every call.

5. **Each provider's sandbox interacts cleanly with a token-only endpoint, and the fix is to let workers reach that endpoint — not to widen sandbox filesystem access to the key.** `agy`'s standard sandbox already blocks reads to `<home>/.config/apm/app/…`, `<home>/.cache/apm/…`, and `<home>/.config/gh/` with `EPERM` (confirmed live in #107's report, section 5). That is the right instinct: the sandbox is protecting the key. The problem is that it also blocks minting, so `agy` workers currently need `BypassSandbox: true` for identity. A token file inside the worktree (sandbox allows `{worktree}`) or a socket at a path the sandbox allows (`agy-settings.json` `read_file` rule) fixes this without weakening the sandbox. `codex`'s `workspace-write` sandbox (`permissions/codex.example.json`: `networkAccess: true`) and `claude`/`codebuddy`'s `acceptEdits` mode (which follows the user's permission rules) both work with either a token file in the worktree or a socket endpoint.

6. **The migration is additive and backward compatible at every phase.** Phase 1 (token file) adds one env var and one wrapper branch; the key layout does not change. Phase 2 (broker) adds an opt-in daemon and an OS keychain store; `appDir()` (`identity.mjs:154`) stays as the fallback. Phase 3 (deprecate direct key read) is a config flag (`identityBroker: required`) that makes the wrappers refuse local minting. No phase breaks a working install.

---

## Evidence

### 1. Current key storage and minting path

The GitHub App private key and client-id live in a per-repository directory owned by the maintainer:

```js
// workflow/lib/identity.mjs:154
export const appDir = (slug) => path.join(process.env.XDG_CONFIG_HOME || path.join(home(), ".config"), "apm", "app", slug.replace("/", "-"));
const cacheFile = (slug) => path.join(process.env.XDG_CACHE_HOME || path.join(home(), ".cache"), "apm", "app", `${slug.replace("/", "-")}.json`);
```

`token()` reads the key from disk whenever the cached token is not fresh (less than 5 minutes of life left):

```js
// workflow/lib/identity.mjs:183-196
export async function token(slug) {
  const file = cacheFile(slug);
  let cached;
  try { cached = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
  if (!tokenIsFresh(cached)) {
    const dir = appDir(slug);
    cached = await installationToken({
      clientId: fs.readFileSync(path.join(dir, "client-id"), "utf8").trim(),
      privateKey: fs.readFileSync(path.join(dir, "app.pem"), "utf8"),
      repo: slug,
    });
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, JSON.stringify(cached), { mode: 0o600 });
  }
  return cached.token;
}
```

`installationToken()` (`identity.mjs:164-178`) mints a 9-minute JWT (RS256) from the private key and exchanges it for an installation token (`POST /app/installations/<id>/access_tokens`). The token's `expires_at` is 1 hour from GitHub.

The `gh` and `git` wrappers call this on every network operation:

```sh
# workflow/identity/bin/gh:17
tok=$(APM_IDENTITY=human APM_IDENTITY_FORCED=$APM_IDENTITY node "$kit/bin/apm-flow.mjs" identity token --optional) || exit 1
```

`bin/apm-flow.mjs:1547-1583` resolves the `identity token` subcommand: it reads only the `identity` setting (not the full config, since #114), and calls `token(repoSlug(root))` — which reads the key. `APM_IDENTITY=app` makes every failure exit 1 (fail-closed, #114), but the key is still on disk and still read by the same process the wrapper spawns.

### 2. Who can read the key

| Principal | Can read `app.pem`? | How |
|---|---|---|
| The maintainer's human shell | Yes | Direct filesystem access (same user) |
| Overseer / dispatcher (`apm-flow dispatch`, `apm-flow spawn`) | Yes | Runs as the user, unsandboxed |
| `claude` / `codebuddy` worker (`acceptEdits`) | Yes | Follows the user's permission rules; same-user filesystem reads are allowed unless explicitly denied |
| `codex` worker (`workspace-write` sandbox) | No (by default) | Sandbox limits writes to the workspace; reads follow `writable_roots` and OS perms. With `allowGitMetadata: true` (`permissions/codex.example.json`) it gains the git dir, not `<home>/.config/apm/app` |
| `agy` worker (standard sandbox) | No | `EPERM` on `<home>/.config/apm/app/…` (confirmed in #107's report, section 5) |
| `agy` worker (`BypassSandbox: true`) | Yes | Unsandboxed |

The `doctor` check for the key's mode (`workflow/lib/doctor.mjs:204, 396`) warns only when `app.pem` is readable by *other* users (`mode & 0o077`). Same-user reads — the entire threat model here — are the intended behavior, because the overseer itself is same-user.

### 3. How the worker environment is built

`workerEnv()` is the single place the dispatcher controls a worker's environment:

```js
// workflow/lib/dispatch.mjs:449-457
export function workerEnv(bot = false, base = process.env) {
  const env = { ...base };
  delete env.APM_ROLE;
  if (bot) {
    env.PATH = [WRAPPER_DIR, ...(env.PATH || "").split(path.delimiter).filter((d) => d && d !== WRAPPER_DIR)].join(path.delimiter);
    env.APM_IDENTITY = "app";
  }
  return env;
}
```

Both `dispatch.mjs:557` (`runAgent`) and `spawn.mjs:125` (`startDetached`) call `workerEnv(config.identity === "app")`. This is the natural injection point for a token file path or a broker socket address: the overseer already decides what the worker sees.

### 4. Provider sandbox models and their filesystem boundaries

| Provider | Sandbox model | Filesystem boundary | Network | Identity today |
|---|---|---|---|---|
| `claude` | `acceptEdits` (default); `--dangerously-skip-permissions` (opt-in) | User permission rules (`permissions.allow`/`deny`); no hard FS jail | Allowed | Wrapper sets `GH_TOKEN`; can read `appDir` unless denied |
| `codebuddy` | `acceptEdits` (default); `--dangerously-skip-permissions` (opt-in) | Same as `claude` | Allowed | Same as `claude` |
| `codex` | `workspace-write` (`exec --sandbox workspace-write`); `--dangerously-bypass-approvals-and-sandbox` (opt-in) | Workspace writes + `writable_roots`; reads follow OS perms | `networkAccess: true` needed (`providers.mjs:456-461`) | Wrapper sets `GH_TOKEN`; network needs the flag; key path not in workspace |
| `agy` | Standard sandbox (default); `BypassSandbox: true` (opt-in) | `{repo}`, `{worktree}`, `{state}`, `{skills}` + `git-worktree` dirs (`agy-settings.json`); everything else `EPERM` | Allowed in standard sandbox | Wrapper sets `GH_TOKEN`, but minting fails (`EPERM` on `appDir`/`cacheFile`); needs `BypassSandbox: true` today |

The `agy-settings.json` template (`workflow/templates/agy-settings.json`) already restricts reads to `read_file({repo})`, `read_file({worktree})`, `read_file({state})`, `read_file({skills})`. A token file placed in `{worktree}` or `{state}` is readable; the key in `<home>/.config/apm/app` is not. This is exactly the separation the maintainer asked for: the sandbox already enforces it; the kit just needs to stop asking workers to read the key.

### 5. Token lifetime vs. worker lifetime

GitHub App installation tokens expire 1 hour after minting (`identity.mjs:176`). `tokenIsFresh()` (`identity.mjs:180`) requires at least 5 minutes of remaining life. `dispatch.timeoutMinutes` defaults to 240 minutes (`config.mjs:53`), so a worker can run up to 4 hours — four token lifetimes. The current design handles this by re-minting on every `gh`/`git` call (the wrapper runs `identity token` per operation), which works but requires the key on every call. The token-file design needs a refresher; the broker design does not (it refreshes internally).

### 6. Prior art in the codebase

- `identity.mjs:2-3`: "Attribution only, not isolation: an agent can still reach the person's own gh login." This report addresses the isolation gap that comment names.
- #107's report (section 5) confirmed `agy` sandbox `EPERM` on `<home>/.config/apm/app/…`, `<home>/.cache/apm/…`, and `<home>/.config/gh/config.yml`. The standard sandbox already protects the key; the kit works around it by running `agy` unsandboxed for identity, which is the opposite of the goal.
- #114 (merged) made the wrappers fail-closed when `APM_IDENTITY=app` and decoupled `identity token --optional` from full config validation (`identitySettings()`, `config.mjs:312-319`). This report builds on that: fail-closed means the wrapper can safely prefer a broker/token-file and fall back to local minting only in legacy mode.
- #119 (in progress) adds `apm-flow identity check --json` as the canonical identity self-test. The `agy-settings.json` template already allows `command(apm-flow identity check)` in its `read` group (`workflow/templates/agy-settings.json:41`). A broker's `identity check` would verify the broker endpoint, not the key path.

---

## Broker/IPC options and trade-offs

### Option A: Unix domain socket broker daemon

**Design.** A long-running host process (`apm-flow identity broker`) holds the private key in memory (or reads it from an OS keychain at startup) and listens on a Unix domain socket at `<runtime-dir>/apm/broker.sock` (`XDG_RUNTIME_DIR` on Linux, `/var/folders/…/apm` on macOS). The wrapper's `identity token` call becomes a socket request: the broker returns a cached (still-fresh) installation token, or mints a new one and caches it. The socket is mode 600, owned by the user. `workerEnv()` exports `APM_BROKER_SOCKET=<path>`; `identity token` checks that var first.

| Property | Assessment |
|---|---|
| Key isolation | Strong: the key never touches a path the worker can read. The worker sees only the socket, which returns tokens. |
| Refresh | Excellent: the broker refreshes proactively (e.g., at the 5-minute freshness threshold) and always returns a valid token. The wrapper's per-call model needs no change. |
| Sandbox interaction | Good: the socket path can be added to `agy-settings.json` `read_file` rules and to `codex`'s `writable_roots`/network config. The socket exposes only tokens, so allowing it is safe. `claude`/`codebuddy` need no change. |
| Failure mode | If the broker is down, the wrapper falls back to local minting (legacy) or fails closed (`APM_IDENTITY=app`). The broker is stateless beyond its token cache, so a crash loses nothing but the cached token. |
| Audit | The broker can log every token request (slug, caller pid, timestamp) for observability. |
| Complexity | New daemon lifecycle: start on demand (socket activation or first-call spawn), restart on crash, stop on logout. Needs a socket directory with stable permissions. |
| Provider-agnostic | Yes: the broker is a host process; the wrapper is the same for every provider. |

### Option B: Per-run scoped token file (recommended for Phase 1)

**Design.** Before spawning a worker, the overseer mints an installation token (using the existing `token()` function, which it can call because it runs unsandboxed) and writes it to a mode-600 file at a path the worker's sandbox allows — inside the worktree (`<worktree>/.apm/token`), the state directory (`<state>/tokens/<run-id>`), or a per-run temp path. `workerEnv()` exports `APM_TOKEN_FILE=<path>`. The wrapper reads the token from the file instead of calling `identity token`; if the file is missing or the token is stale, it falls back to local minting (legacy) or fails closed (`APM_IDENTITY=app`).

| Property | Assessment |
|---|---|
| Key isolation | Strong: the worker reads a short-lived token (1h), never the key. The key path is never in the worker's environment or filesystem reach. |
| Refresh | Moderate: a token file is a snapshot. For workers >1h, a refresher process (the overseer's `watch`, which already monitors workers via the state `agents.md` ledger, `workflow/lib/watch.mjs`) rewrites the file before the token expires. The wrapper's per-call read picks up the new token. |
| Sandbox interaction | Excellent: the file goes where the sandbox already allows reads (`{worktree}` or `{state}`). No new sandbox rules for `agy`; `codex` needs `writable_roots` for `{state}` (already partially there via `allowGitMetadata`); `claude`/`codebuddy` need nothing. |
| Failure mode | If the file is missing or stale, the wrapper falls back to local minting (legacy) or fails closed. A stale token file is no worse than the current cache (`cacheFile`, `identity.mjs:155`). |
| Audit | The overseer already records the run (state `agents.md` ledger, `stats.mjs`); the token file's mtime correlates with mint time. |
| Complexity | Low: one new env var, one wrapper branch, one overseer step before spawn. No daemon. |
| Provider-agnostic | Yes: the env var and file are the same for every provider. |

**Placement of the token file.** The worktree (`<worktree>/.apm/token`) is the most sandbox-friendly choice: every provider's sandbox allows reads (and most allow writes) to the worktree. The downside is that the token lives next to the code; a mode-600 file and the 1-hour TTL limit the risk. The state directory (`<state>/tokens/<run-id>`) is cleaner but `agy`'s sandbox allows `read_file({state})` already, and `codex`'s sandbox needs it added. Either works; the worktree is simpler for Phase 1.

### Option C: Paseo-daemon-mediated minting

**Design.** The Paseo daemon (which already manages provider processes and injects `env.PATH` per provider, `identity.mjs:90-117`) mints the token and injects it as `GH_TOKEN` in `agents.providers.<id>.env`. Workers get the token in their environment directly, with no wrapper minting step.

| Property | Assessment |
|---|---|
| Key isolation | Strong: the daemon holds the key; workers get a token in `env`. |
| Refresh | Poor for long workers: `env` is set at process start and cannot be refreshed mid-run. A 4-hour worker gets one 1-hour token. The wrapper would still need a refresh path (back to Option A or B). |
| Sandbox interaction | Good: `env` is always visible regardless of sandbox. |
| Failure mode | Tied to the Paseo daemon lifecycle; not everyone uses Paseo (`identity: app` works without it). |
| Complexity | Moderate, but Paseo-specific. The maintainer's constraint (#107 decision) is that identity stays "provider-agnostic core capabilities." Paseo is one provider host, not the only one. |
| Provider-agnostic | No: only Paseo-managed providers benefit. `apm-flow spawn` and `apm-flow dispatch` start workers directly, not through Paseo. |

**Verdict:** Useful as an *additional* injection path for Paseo users, not as the core mechanism. The token-file (B) or broker (A) design covers Paseo and non-Paseo alike.

### Option D: `gh` credential helper talking to a host process

**Design.** git's credential helper protocol calls a helper to fill `username`/`password` for a remote. `gh auth git-credential` already does this. A custom helper (`apm-flow identity credential`) could talk to a broker or read a token file and return the installation token as the "password" for `https://github.com`.

| Property | Assessment |
|---|---|
| Key isolation | Strong for git: the helper holds the key or talks to the broker; git gets only the token. |
| Refresh | Excellent for git: the helper is called per-operation, so always fresh. |
| Sandbox interaction | Good: the helper is a host process; the worker's git calls it via the configured `credential.helper`. |
| Failure mode | Helper-not-found falls back to git's other helpers or fails. |
| Complexity | Moderate, and **git-only**: `gh` does not use the credential helper protocol — it reads `GH_TOKEN` from the environment. So this option covers `git push`/`fetch` but not `gh api`/`gh pr create`. The `gh` wrapper would still need Option A or B. |
| Provider-agnostic | Partial: covers git across providers, but not `gh`. |

**Verdict:** A complement to Option A or B for the git path, not a substitute. The `gh` wrapper still needs a token source. Not worth the complexity on its own.

### Option E (recommended): Hybrid — token file (Phase 1) + optional broker (Phase 2)

**Design.** Ship Option B first (token file, one slice, backward compatible). Then add Option A (broker daemon, opt-in) for centralized key management and zero-touch refresh. The wrapper's `identity token` resolution order:

1. `APM_BROKER_SOCKET` set and broker reachable → ask the broker.
2. `APM_TOKEN_FILE` set → read the file (refresh check).
3. Neither set, or both fail → local minting from `appDir()` (legacy, fail-closed when `APM_IDENTITY=app`).

Phase 3 adds `identityBroker: required` (a config key) that makes the wrapper refuse step 3, so the key is never read inside a worker.

| Property | Assessment |
|---|---|
| Key isolation | Phase 1: strong (token file). Phase 2: strongest (broker + keychain). Phase 3: complete (local minting refused). |
| Refresh | Phase 1: overseer watch refreshes the file. Phase 2: broker refreshes internally. |
| Sandbox interaction | Every phase works with every provider's sandbox by placing the token file / socket where the sandbox allows. |
| Backward compatibility | Every phase is additive; an old install without the new env vars or the broker works exactly as today. |
| Complexity | Phased: Phase 1 is small; Phase 2 is larger but opt-in; Phase 3 is a config flag. |

---

## Recommended phased migration plan

### Phase 1: Per-run scoped token file (Priority P1, Size M)

The overseer/dispatcher mints a token and writes it to a per-run file; the wrapper reads it instead of the key.

**Changes:**
- `workerEnv()` (`dispatch.mjs:449-457`): when `bot` is true, mint a token (via `token(repoSlug(root))`, which the overseer can call) and write it to `<worktree>/.apm/token` (mode 600); export `APM_TOKEN_FILE=<path>`.
- `workflow/identity/bin/gh` and `git`: before calling `apm-flow identity token`, check `APM_TOKEN_FILE`; if set and the token is fresh, use it directly. If stale or missing, fall through to `identity token` (which fails closed under `APM_IDENTITY=app`).
- `bin/apm-flow.mjs` (`identity token`): add `APM_TOKEN_FILE` as the first resolution step, mirroring the wrapper.
- The overseer's `watch` (or a lightweight timer in `spawn.mjs`/`dispatch.mjs`): refresh the token file before it expires (at the 5-minute freshness threshold) for long-running workers.
- `doctor`: add a check that `APM_TOKEN_FILE`, when set in an agent session, is readable and holds a fresh token.
- `agy-settings.json`: no change needed (`read_file({worktree})` already allows the file).

**Backward compatibility:** Without `APM_TOKEN_FILE` (human shells, old installs, non-app repos), the wrappers behave exactly as today. The key layout (`appDir()`) does not change.

**Follow-up issue:** file as `Priority:P1`, `Size:M`, `Area:Kit`.

### Phase 2: Optional broker daemon + OS keychain (Priority P2, Size L)

An opt-in `apm-flow identity broker` daemon holds the key and serves tokens over a Unix domain socket. The key moves to an OS keychain (macOS Keychain via `security`, Linux `libsecret`/`secret-tool`) with `appDir()` as the fallback.

**Changes:**
- New `apm-flow identity broker` subcommand: start/stop/status. Listens on `<runtime-dir>/apm/broker.sock` (mode 600). Loads the key from the keychain or `appDir()`. Caches the installation token; refreshes at the freshness threshold. Returns tokens over the socket.
- `apm-flow identity keys --slug <slug>`: additionally stores the key in the OS keychain (with `appDir()` as a transitional fallback).
- `workerEnv()`: when the broker is running, export `APM_BROKER_SOCKET=<path>` instead of (or alongside) `APM_TOKEN_FILE`.
- `identity token` (`bin/apm-flow.mjs`): check `APM_BROKER_SOCKET` first; fall back to `APM_TOKEN_FILE`; then local minting.
- `agy-settings.json`: add `read_file(<runtime-dir>/apm/broker.sock)` to `read` (or a `{broker}` placeholder).
- `doctor`: check the broker is reachable when `APM_BROKER_SOCKET` is set; check the keychain entry exists when `identityBroker` is configured.
- `README.md` / `docs/bot-identity.md`: document the broker as an opt-in hardening step.

**Backward compatibility:** The broker is opt-in. Without it, Phase 1 (token file) or legacy local minting works. The keychain store is additive; `appDir()` remains the fallback for installs that do not use it.

**Follow-up issue:** file as `Priority:P2`, `Size:L`, `Area:Kit`, `Depends on #<phase-1 issue>`.

### Phase 3: Deprecate direct key read in workers (Priority P3, Size S)

A config key `identityBroker: required` (or `workerKeyAccess: denied`) makes the wrappers refuse local minting. The key is read only by the overseer and the broker.

**Changes:**
- `config.mjs`: add `identityBroker` (`optional` | `required`, default `optional`).
- `identity token` (`bin/apm-flow.mjs`): when `identityBroker === "required"` and neither `APM_BROKER_SOCKET` nor `APM_TOKEN_FILE` is available, fail closed with an actionable error.
- `doctor`: warn when `identityBroker: required` but no broker or token-file path is configured for agent sessions.
- `README.md` / `docs/bot-identity.md`: document the hardened mode.

**Backward compatibility:** Default stays `optional`. Only repositories that opt in lose local minting in workers.

**Follow-up issue:** file as `Priority:P3`, `Size:S`, `Area:Kit`, `Depends on #<phase-2 issue>`.

---

## Failure modes and how each option handles them

| Failure | Current (local mint) | Token file (B) | Broker (A) |
|---|---|---|---|
| Key revoked / App uninstalled | Wrapper fails closed (#114) | Same; overseer fails when minting the file | Broker fails to mint; returns error; wrapper fails closed |
| Network down (cannot reach GitHub) | Cached token used until stale; then fails | Token file holds the last minted token until stale; then fails | Same as current (broker caches) |
| Worker outlives token TTL (1h) | Re-mints per call (needs key) | Refresher rewrites file; if refresher dies, token goes stale and wrapper falls back to local mint (or fails closed) | Broker refreshes internally; always fresh |
| Broker daemon crash | N/A | N/A | Wrapper falls back to token file or local mint (Phase 1+2); fails closed if Phase 3 |
| Sandbox blocks the token source | Breaks minting (current `agy` behavior) | Token file in `{worktree}` is always readable | Socket path added to sandbox allowlist; safe because it returns only tokens |
| Config version skew | `identitySettings()` reads only `identity` (#114) | Same; overseer uses `loadConfig()` but is unsandboxed | Broker uses `identitySettings()`, same as #114 |
| Compromised worker tries to read the key | Succeeds (key on disk, same user) | `agy`/`codex`: fails (sandbox blocks `appDir()`). `claude`/`codebuddy`: key still readable at `appDir()` (`acceptEdits` has no hard FS jail) until Phase 2 moves it to a broker/keychain, or `permissions` denies the path; the worker no longer needs to read it for minting | Fails (key in broker/keychain, not on a worker-readable path) |

---

## Follow-up slices

1. **Phase 1: per-run scoped token file**
   - **Priority:** `Priority:P1`
   - **Size:** `Size:M`
   - **Scope:** `workerEnv()` mints and writes a token file; `workflow/identity/bin/{gh,git}` and `bin/apm-flow.mjs` (`identity token`) read `APM_TOKEN_FILE` first; overseer `watch` refreshes the file before expiry; `doctor` checks the file in agent sessions; tests for the new resolution order and refresh.
   - **Acceptance:** A worker whose sandbox blocks `appDir()` (e.g., `agy` standard sandbox) mints no token itself and still authenticates as the App; the key path never appears in the worker's environment. For `claude`/`codebuddy` (`acceptEdits`, no hard filesystem jail), the worker no longer needs to read the key for minting, but the key remains readable at `appDir()` until Phase 2 moves it to a broker/keychain or `permissions` denies the path.

2. **Phase 2: optional broker daemon + OS keychain**
   - **Priority:** `Priority:P2`
   - **Size:** `Size:L`
   - **Scope:** `apm-flow identity broker` (start/stop/status) serving tokens over a Unix domain socket; `identity keys` stores the key in macOS Keychain / `libsecret`; `workerEnv()` exports `APM_BROKER_SOCKET`; `identity token` checks the broker first; `agy-settings.json` allows the socket; `doctor` checks broker reachability; README and `docs/bot-identity.md` document the opt-in.
   - **Depends on:** Phase 1.

3. **Phase 3: deprecate direct key read in workers**
   - **Priority:** `Priority:P3`
   - **Size:** `Size:S`
   - **Scope:** `identityBroker: required` config key; `identity token` refuses local minting when set and no broker/token-file is available; `doctor` warns on misconfiguration; docs.
   - **Depends on:** Phase 2.

4. **Sandbox allowlist for the token source (cross-cutting)**
   - **Priority:** `Priority:P1`
   - **Size:** `Size:S`
   - **Scope:** Update `workflow/templates/agy-settings.json` and `workflow/templates/permissions/codex.example.json` so the token file path (Phase 1) and broker socket (Phase 2) are readable without `BypassSandbox: true`; document in `docs/bot-identity.md` that `agy` no longer needs unsandboxed mode for identity.
   - **Depends on:** Phase 1 (can ship together).
