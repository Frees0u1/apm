# Feedback and development

## Feedback

File a bug report or feature request on this kit's repository with `apm-flow request file --upstream`. The command needs no local checkout. It needs a `gh` login.

```sh
apm-flow request check --upstream --type Bug --title "doctor hangs on labels" --body "What I ran, what I saw, what I expected."
apm-flow request file --upstream --type Bug --title "doctor hangs on labels" --body "What I ran, what I saw, what I expected."
apm-flow request file --upstream --type Feature --title "Size:XL" --file notes.json
```

The command opens a **public** issue on the kit's repository, never on the repository you run it in, with your `gh` login. It reads the labels and the issue types from the kit's own `.github/apm/config.yml`. If only `.github/apm.example.yml` exists, the command fails with a migration error. The local catalog does not decide them. The issue starts in `Triage` and has the type you pass.

- The command adds the `apm-flow`, Node and OS versions in an `### Environment` section. Pass `--no-env` to leave the section out. The command adds no other fact about your machine or repository.
- `request check --upstream` runs the same check and writes nothing. Use it to validate a draft before you file.
- Both `request check` and `request file` check open issues for the same normalized title. By default (`intake.duplicateTitle: warn`), each match prints a `warning:` line and exits 0. Set `intake.duplicateTitle: error` to fail before any write, or `off` to skip the check. `request check` skips the live lookup when offline or when no repository slug or `gh` runner is available.
- A second run with the same `--request-id` finds the issue by its marker and creates no second issue.
- If the kit's repository refuses the issue type (HTTP 422), the command files the issue once more without the type.
- GitHub drops the labels and the type of a filer without push access, and that filer cannot repair them. The readback prints each difference as a `note:` line with no `recover:` line. The command exits 0 when the issue exists. The kit's maintainer triages it.
- Forks can redirect the command with `APM_FEEDBACK_REPO=owner/repo`.

One label rule applies to every caller, with or without `--upstream`. The state is `Triage` or `Backlog`. The only other labels are priority and area. The command refuses a size, mode, verdict or extra state label before it writes.

## Develop

See [CONTRIBUTING.md](../CONTRIBUTING.md#develop) for the quick-start commands and contributor workflow. This section documents the repository's architecture checks, lint rules, ratchets, and verification tools.

### Lifecycle

`test/lifecycle.test.ts` keeps the `stateDiagram-v2` block in `workflow/spec/states.md` synchronized with issue state moves in code (`workflow/lib/lifecycle.mjs`): `BOARD_TRANSITIONS` in `shared/contracts.ts` plus `ENGINE_MOVES`.

Each `setState(…, STATES, …)` call carries a `// lifecycle: <id>` tag naming its table entry. The test fails on an untagged call, an unknown id, or an unused entry. Update the diagram, table, and tag together, and run `npm run state-chart` (`-- --out <file>`) to generate the review artifact.

### Lint rules and boundaries

`npm run lint` enforces repository constraints in `eslint.config.mjs`:

- Every Node built-in import must use the `node:` prefix.
- `shared/` imports no Node built-ins (static, dynamic, or `require`) because Paseo bundles it for the client.
- `client/` imports no `child_process`, `net`, `http`, `https`, `dgram`, or `tls`.
- `test/` imports no `net`, `http`, `https`, `dgram`, `tls`, or `http2` as values (`import type` is allowed).
- Library code (`workflow/lib`, `server`, `shared`, `client`, `index.*`) forbids `console.log`.
- `client/`, `server/`, `shared/`, and `index.*` may not derive paths from `import.meta.dirname`, `.filename`, or `.url` except as the argument to `moduleDir(...)`.
- Flat config does not merge rule options across blocks, so add new restrictions to the existing composed block.
- `test/plugin-boundary.test.ts` enforces that relative imports do not escape `client/`, `server/`, or `shared/`.
- Custom rules in `eslint/rules/`: `apm/no-issue-refs` forbids issue references such as `#123` in source comments (put format examples in backticks), and `apm/disable-needs-reason` requires ` -- <reason>` on every `eslint-disable` directive. `test/scans/lint-ratchet.test.mjs` caps total directives (lower `BASELINE` when removing one).

Additional repository lint rules (there is no separate `workflow/spec` page for these; this section is the specification):

- **Module boundaries in `workflow/lib`**: Enforced by `constraints: engine backends` and `constraints: pure broker, policy and provider adapters` in `eslint.config.mjs` (tested in `test/scans/lint-rules.test.mjs`).
  - Files under `workflow/lib/engine/backends/` import nothing from `workflow/lib/engine/` except `../models.mjs`.
  - `workflow/lib/broker*.mjs`, `workflow/lib/policy.mjs`, and `workflow/lib/providers/**` perform no IO: no `node:fs`, `node:child_process`, `node:os`, or `process`. Callers pass host facts in (`hostContext(repo)` in `workflow/lib/engine/permissions.mjs` for `{ home, defaultBranch, binExists }`, and `placeholderValues` in `agysettings.mjs` for `home`). Only direct imports are checked. Move IO to the caller instead of adding `eslint-disable`.
- **Markdown links (`scripts/check-links.mjs`)**: `npm run lint` runs this script after ESLint. It reads every git-tracked `*.md` file. It reports `file:line link — missing` for a relative link, image or reference target that does not exist. It reports `file:line link — anchor` for a `#fragment` that matches no heading in the target Markdown file. For `workflow/spec/*.md`, the script also checks each relative link against `package.json` `files` (directory prefixes, exact paths and wildcard entries). It reports `file:line link — unshipped` when a target resolves outside the packaged paths or outside the repository tree. Anchors follow the GitHub slug rules (Unicode letters stay, a duplicate heading gets `-1`, `-2`). Explicit `<a id>` targets count. Code blocks and inline code are ignored. External and root-absolute links are not checked. The `EXCLUDE` list in the script names historical records that are not scanned as sources: `CHANGELOG.md`, `docs/workflow-kit-plan.md`, `docs/design.md` and `docs/architecture-v2/**`. Links into those files are still checked. The script exits 1 on any problem. Tests: `test/check-links.test.mjs`.
- **No silent catch (`apm/no-silent-catch`)**: Empty `catch` blocks (even with comments) are lint errors in every linted directory (`allowEmptyCatch` is disabled). Empty `.catch` callbacks are also errors, for example `.catch(() => {})`, `.catch((e) => {})` and `.catch(function () {})`. Handle or rethrow the error. When ignoring is intentional, call `ignore("why", e)` from `shared/ignore.mjs`. It writes to stderr only when `APM_DEBUG` is set. It imports no Node modules.
- **No fallback-only catch (`apm/no-fallback-catch`)**: In `workflow/`, `bin/`, `server/`, `index.server.ts`, `shared/` and `client/`, a `.catch` call with one arrow or function argument is an error when the callback only returns `null`, `undefined`, `void 0`, `[]` or `{}`. This holds for an expression body (`.catch(() => null)`) and for a block with one `return` statement. The callback parameters do not matter, so `.catch((e) => null)` is also an error. A callback that handles the error passes. For an intentional fallback, call `ignore("why", e)` before the same `return`. A named handler (`.catch(handler)`) is not checked. `test/` and `scripts/` are out of scope. The rule has no recorded suppression. Tested by `test/scans/lint-quality-rules.test.mjs`.
- **No timers in the engine**: In `workflow/lib/engine/**`, `setTimeout`, `setInterval`, `setImmediate`, `Atomics.wait`, and `node:timers` / `node:timers/promises` imports are lint errors. Return and let `server/engine-host.ts` tick again. Only the lock retry in `locked()` (`workflow/lib/engine/store.mjs`) is exempt.
- **No provider branch (`apm/no-provider-branch`)**: In `workflow/**/*.mjs` and `bin/**/*.mjs` (excluding `workflow/lib/providers/**` and `workflow/lib/providers.mjs`), branching on literal provider ids (`PROVIDER_IDS`) is forbidden (`===`, `!==`, `==`, `!=`, `case`, property access, `in`, `.includes`/`.has`/`.indexOf`, or object/array/Map literals with 2+ provider ids). Put provider facts in `workflow/lib/providers/` and read via `providerFor(id)`.
- **One settings writer (`apm/no-settings-path`)**: `confineWorktree` (`workflow/lib/engine/confine.mjs`, via `updateLocalSettings`, which never overwrites invalid JSON and is also used by `apm-flow identity session`) writes `<provider>/settings.local.json`, and `workflow/lib/hooks.mjs` writes hook `settings.json`. Elsewhere in `workflow/`, `bin/`, `server/`, `shared/`, and `scripts/` (excluding `workflow/lib/providers/**` and `providers.mjs`), literal `settings.json` or `settings.local.json` path segments are forbidden (`agy-settings.json` is allowed). Read paths from the adapter (`providerFor(id).localProfile`, `resolveProvider(...).hookSettings`).
- **Shared helpers (`shared/helpers.mjs`)**: The file has no Node import, so `client/` can use it. It exports four helpers. `sameName(a, b)` compares two names without case. `firstLine(value)` gives the first non-blank line of an error (its `message`, when the message has text) or of any value, trimmed. `shortSha(sha, length = 7)` gives the first characters of a commit SHA, or `""` for a falsy SHA. Add a placeholder at the call site: `shortSha(x) || "-"`. `utcDay(time)` gives the UTC day `YYYY-MM-DD` of a time. Each helper has its own lint rule. The rules apply to `workflow/`, `bin/`, `server/`, `shared/`, `client/` and `scripts/`. `shared/helpers.mjs` is exempt. Each rule has its own rule ID, so a suppression stays separate. Tests: `test/scans/lint-quality-rules.test.mjs`, `test/shared-helpers.test.mjs`.
  - `apm/no-inline-first-line`: reports `<expr>.split("\n")[0]` and `<expr>.split("\n").at(0)`. The separator can also be the regex `/\n/` or `/\r?\n/`. It does not report `split("\n", 1)[0]`. A marker line uses that form, and there a blank first line must not match.
  - `apm/no-inline-short-sha`: reports `.slice(0, 7)` and `.slice(0, 12)` on a name or member whose last name has one of the whole words `sha`, `head`, `oid`, `commit` or `revision` in it. The rule reads words from camelCase and snake_case, so `headSha` and `commit_sha` match. The names `commits`, `headers`, `repoId` and `sha256` do not match. The rule looks through `String(x)`, `x ?? ""`, `x || y`, `x && y`, `x?.`, `x!` and `x as T`. A hash digest such as `.digest("hex").slice(0, 12)` and an array slice are not reported.
  - `apm/no-inline-utc-day`: reports `<expr>.toISOString().slice(0, 10)`.
  - `apm/no-inline-same-name`: reports a comparison with `===`, `!==`, `==` or `!=` when both sides end in a `toLowerCase()` call with no argument. The call can use `?.`. Use `sameName(a, b)` from `shared/helpers.mjs`. It gives `true` only when both values are strings that are equal without case. A `null` or `undefined` value never matches. A comparison with one lowered side, for example `body.trim().toLowerCase() === cmd`, is not reported.
  - `apm/no-inline-label-names`: reports `.map(cb)` on `X.labels`, `X?.labels`, `(X.labels || [])` or `(X?.labels ?? [])` when `cb` returns only the label name. The forms are `l.name`, `l?.name`, `l.name ?? l` and `typeof l === "string" ? l : l.name`. Use `labelNames(item)` from `shared/queue-order.mjs`. It gives `[]` for a null item or missing labels, accepts string and `{ name }` entries, and drops entries with no name. A map that returns a pair or an object, for example `config.labels.map((l) => [l.name, l.group])`, is not reported. `shared/queue-order.mjs` is exempt from this rule.
- **One atomic writer (`apm/no-direct-write`)**: In `workflow/**/*.mjs` and `bin/**/*.mjs`, direct `writeFileSync` calls are forbidden. Use `atomicWrite(file, text, { mode, dirMode })` from `workflow/lib/atomic-write.mjs` instead. That module re-exports `server/atomic-write.mjs`, because the board plugin (`server/settings.mjs`) uses the same writer and cannot import `workflow/`. `workflow/lib/mutex.mjs` and `workflow/lib/config/settings.mjs` re-export their `server/` modules for the same reason. `atomicWrite` writes a sibling temporary file with `flag: "wx"`, renames it onto the target, and removes the temporary file on error. `apm/no-state-fs` also checks `atomicWrite` calls against engine state paths. Only `workflow/lib/atomic-write.mjs` and the recorded allowlist in `eslint.config.mjs` are exempt:
  - `workflow/lib/mutex.mjs` (exclusive lockfile creation and stale takeover)
  - `workflow/lib/permissions.mjs` (create-if-absent initial permission profile)
  - `workflow/lib/github.mjs` (private temporary `gh --input` payload)
  - `workflow/lib/prassets.mjs` (files inside a temporary `pr-assets` checkout)
  - `workflow/lib/engine/state/activity.mjs` (open fd write with `fsyncSync` before rename)
  - `workflow/lib/engine/state/files.mjs` (hard-link and timestamp swap during legacy run migration)
- **Temporary state is cleaned up**: Tested by `test/scans/lint-quality-rules.test.mjs`. None of these rules has a recorded suppression.
  - `apm/temp-dir-cleanup` (`workflow/`, `bin/`, `scripts/`, `server/`, `shared/`, `client/`): a `mkdtemp` / `mkdtempSync` result is bound to a name, and the next statement is a `try` whose `finally` removes that name (`rm`, `rmSync`, `rmdir`, `rmdirSync`). `test/` is out of scope. A script that needs a signal handler keeps the handler next to the `try`.
  - `apm/timer-needs-handle` (same directories): a `setInterval` whose return value is thrown away is an error. Keep the handle and clear it on stop or dispose.
  - `apm/effect-needs-cleanup` (`client/`): a `useEffect` / `useLayoutEffect` callback with a block body that starts a timer, `requestAnimationFrame`, a listener (`addEventListener`, `addListener`, `subscribe`), an `AbortController`, `EventSource`, `WebSocket` or an observer returns a cleanup function. A concise arrow body passes.
- **Effects have a dependency array (`apm/effect-needs-deps`)**: In `client/` and `index.client.tsx`, a `useEffect` or `useLayoutEffect` call with no second argument, or with a literal `undefined`, is an error. Without an array the effect runs after every render. The only exception is the call inside `useLatest` (`client/useLatest.ts`). Tested by `test/scans/lint-quality-rules.test.mjs`. The rule has no recorded suppression.
- **Flat control flow**: `no-else-return` (`allowElseIf: false`), `no-lonely-if` and `max-nested-callbacks` (4) are errors in every linted file.
- **Function size** (`quality: function size`, outside `test/`): `max-depth` 4, `complexity` 20, `no-nested-ternary` and `max-params` 5. The sites over these limits when the rules landed are recorded in `eslint-suppressions.json` (see the suppression ratchet). For a chain keyed on one value use a lookup table, for guard clauses use early returns, and for many parameters use an options object.
- **React Hooks in `client/`**: `rules-of-hooks`, `exhaustive-deps`, `refs`, `purity`, and `set-state-in-effect` are errors. Create `Animated.Value` with `useAnimatedValue` (`client/motion.ts`), keep the latest value of a prop or handler in a ref with `useLatest(value)` (`client/useLatest.ts`), read the clock with `useNow(intervalMs)` (`client/useNow.ts`) and `nowMs()` in handlers, and avoid synchronous `setState` in effect bodies (timers, promises, and subscriptions are fine). The remaining `eslint-disable` lines in `client/Screen.tsx`, `client/Board.tsx` and `client/board-context.ts` carry reasons.

### Ratchets

- **Suppression ratchet (`eslint-suppressions.json`)**: ESLint bulk suppressions hold only `apm/no-provider-branch` when it has sites, and the function-size rules (`complexity`, `max-depth`, `no-nested-ternary`, `max-params`). Their counts per file were recorded once when the rules landed. ESLint counts per file and rule, so a new violation in a file that is at its count fails lint. A stale entry fails too: after a fix, run `npx eslint . --prune-suppressions`. Never raise counts or run `--suppress-all`. Tested by `test/scans/lint-rules.test.mjs`. That test fails when the file records an `apm/no-ui-literal` site.
- **File-size ratchet (`apm/max-lines`)**: Source files outside `test/` may not exceed 1000 lines (`wc -l`). Split by responsibility instead of compressing code. Legacy files over the limit are pinned in `MAX_LINES_PINS` in `eslint.config.mjs` and may not grow; lower or delete pins as files shrink. `test/scans/lint-rules.test.mjs` fails on stale, missing, or unnecessary pins.
- **Skill-size ratchet (`npm run lint:skills`)**: Total lines across `skills/*/SKILL.md` and `agents/*.md` may not exceed `TOTAL_LINES_LIMIT` in `workflow/lib/lint.mjs`. Keep only judgment-bearing rules in skills, cite one canonical location for shared rules, and lower the pin when shrinking text. Tested by `test/skills-line-ratchet.test.mjs`.
- **Unused-export ratchet (`npm run unused-exports`)**: `scripts/unused-exports.mjs` lists each export that no other tracked source imports, as `file:line name`, and prints the total. A named import, a default import, a re-export, a namespace member access (`ns.x`) and a dynamic import that destructures its result or reads one member (`(await import("./x.mjs")).f`) count as uses. Any other use of a namespace or a dynamic import counts all exports of that module. A dynamic import counts when its path is a string literal, a top-level `const` string, or the argument of a one-parameter loader helper such as `lib(name)` in `bin/cli.mjs`. The scan follows a loader helper only in the file that declares it. Thus each command handler module in `workflow/lib/cli/` declares its own top-level `need` and `lib` helpers, and `bin/cli.mjs` loads each handler module with a string literal (`(await lib("cli/config")).quota`). A dynamic import with any other computed path is not followed. A `.d.mts` value declaration whose paired `.mjs` has no export of that name is listed as stale. The plugin entry files (`index.*.ts(x)`) and `eslint.config.mjs` are never listed, because an outside host loads them. Tested by `test/scans/unused-exports-ratchet.test.mjs`. The test fails when the total is above `BASELINE` and when it is below. Lower `BASELINE`, never raise it. Remove the unused export, or import it where it is needed.

### Board i18n

#### Simplified Chinese translation guide

1. **Find every use before translation.** Record each key, component and control type.
   Trace direct calls, key maps and shared messages to the control that displays the text.
   For example, follow `PRIMARY_ACTION_KEYS` from `shared/cards.ts` to the button in `TaskBoard.tsx`.
   Translate the user's action in context. If a key serves different purposes, use separate keys.
2. **Fit the control.** Use two to four Chinese characters for navigation, tabs and buttons where possible.
   Reserve full sentences for hints, dialogs and errors. Check that short labels fit without wrapping or truncation.

   | Control | Length | Example |
   |---|---|---|
   | Navigation | 2–4 characters | 需要你 |
   | Tab | 2–4 characters | 任务 |
   | Primary button | 2–4 characters | 起草 |
   | Placeholder | Short phrase | Issue 编号 |
   | Empty state | One short line | 流水线上没有工作 |
   | Tooltip | One short phrase | 监督者，{mode} |
   | Accessibility label | Short phrase with action and target | 清除失败的请求 |
   | Hint | One sentence | 请选择检出目录。 |
   | Dialog | One sentence per question | 是否放弃草稿？ |
   | Error | Short sentences with cause and recovery | 无法起草请求。请重试。 |

   Keep glossary terms such as `For you` as written, even if they exceed the length limit.

3. **Use one term for each meaning.** Check all uses on the same screen.

   | English | zh-CN | Context |
   |---|---|---|
   | Workspace | 工作区 | Paseo checkout source |
   | Push | 推送 | Notification channel |
   | Inbox | 收件箱 | Notification channel |
   | Off | 关闭 | Notification channel |
   | Pipeline | 流水线 | The Agents view calls this a line in English |
   | Token | Token | Usage count in Stats |
   | Draft | 草稿 | A request or PR in draft form |
   | Draft | 起草 | Create a draft |
   | Archive | 归档 | Archive a session |
   | Reset | 重置 | Restore a setting or reset a quota |
   | Clear | 清除 | Remove an entry, such as a failed request |
   | Needs you | 需要你 | The view title, the sidebar tile, the back button of the Follow-up view and the Supervisor outbox tag |
   | Pending | 待处理 | The Supervisor status. Do not use it for Needs you |
   | Follow-up | 长期追踪 | A tracked question with a schedule and reports |
   | Supervisor | 监督者 | The Agent that watches the repository. Use 监督者 in notices and server messages. Use the board button name “创建新监督者” in the notice |
   | Supervisor swap | Agent 交接 | The engine replaces the supervisor agent (`supervisor.handoff`). It is not the worker model change 换用其他模型 |
   | Issue | Issue | Keep the English word, as in the placeholder Issue 编号 |
   | Delivery | 投递 | A GitHub webhook delivery in Live updates |
   | Advanced | 高级 | Group title; use 高级选项 when the text names the switch or the options |
   | Profile | 配置档 | A named set of APM settings. Also in the panel source badge (配置档：name) and in `kit.panel.status.provider.notInProfile` |
   | Active profile | 活动配置档 | The profile that applies now. "No active profile" reads 没有活动配置档 in Settings, the APM panel and the Follow-up view |
   | Override | 覆盖 | A temporary value that replaces a setting |
   | Layer | 层级 | One source in the settings order (Kit, repository, profile, override) |
   | Kit | 套件 | The workflow kit, also in "Kit rules" (套件规则) |
   | Entry | 条目 | One permission rule that a user adds |
   | Grant | 授权 | A stored permission |
   | Remove | 移除 | Delete an override or an entry |
   | Decision | 处理方式 | Allow, ask or deny of a permission entry |
   | Verify | 验证 | The verifier station and the first-pass tile in Stats |
   | Review | 评审 | The reviewer station and the findings tile in Stats |
   | Checkout | 检出目录 | The repository copy on the host |
   | Verifier | 验证者 | The agent that checks a PR, in the review sheet |
   | Verdict | 验证结论 | The result of the verifier |
   | Revise, request changes | 请求修改 | The action. The state after it is 待修改 |
   | Backing off | 等待重试 | A run that waits before a retry |
   | Implementer | 实现者 | In the shared kit text (cards, waiting, server). Decision cards keep `implementer` in English |
   | Engine, tick | 引擎, 周期 | One engine cycle. Keep `engine.hostLoad` and `apm-flow` commands as written |
   | Run | 运行 | A worker run. Keep the placeholder `{run}` |
   | Turn off (engine) | 停用 | Engine control. 关闭 stays for Close and for an off switch |
   | Drain (engine) | 收尾 | Start no new Agent. Live runs finish |
   | No new work (engine) | 停止领取 | Pick no new issue. In-flight work finishes. The state reads 暂停领取 (`Not taking work`) |
   | Hold, held, park | 挂起 | A held issue, PR or start. Not 搁置 or 暂挂. The engine does not start work on it until the hold ends |
   | Provider | 提供方 | A model provider such as claude. Also use 监督者提供方 and 实现者提供方. Do not use provider, `Provider` or 提供商 |
   | Agent | Agent | Kept in English, also in the decision cards. Not 代理 |

   Do not use the English role words verifier and reviewer in a Stats label. Use 验证 and 评审, as the Agents view does.
   The Stats keys `stats.*` follow this guide. A button that clears the path and uses the found checkout reads 恢复自动.
   The keys `settings.apm.*` and `settings.perm.*` follow this table.

   A hold that ends is a status change. Describe it as 挂起已解除. A suspended run never uses 挂起 or 休眠: it reads 等你处理 (see the Runs table below), and 等待状态已清除 when the suspension ends.

   The `kit.panel.*` keys (`kit.panel.status.*`, `kit.panel.holds.*` and `kit.panel.runs.*`) follow these terms. No `kit.panel.*` value names a workflow label, so `labelNames` has no entry for it. A test in `test/i18n-zh-CN.test.ts` fails when a `kit.panel.*` value uses 搁置 or `Provider`, or 配置 without 档, or when a hold title or a suspended-run text uses the other term. The client keys `runs.suspended.*` and `brief.suspended.title` use the same 等你处理 for a suspended run. The keys `agents.idle.held`, `agents.idle.heldReason` and `agents.booth.holds` show a hold, so they correctly use 挂起. The panel state words follow the engine control terms: `kit.panel.status.state.no-new` reads 暂停领取, and the off state, its header line and the hard-off text read 已停用 and 强制停用. The client keys `engine.provider.notInProfile`, `engine.profile.*`, `engine.providers.*` and `followUp.noProfile` read 配置档.

   The Runs and Agents keys `runs.*` and `agents.*` follow this guide. Use these terms on both screens:

   | English | zh-CN | Context |
   |---|---|---|
   | Slot | 名额 | A run place of a role |
   | Quota | 额度 | Provider usage limit |
   | Broker denial | 权限拒绝 | Runs diagnostics. Do not use 代理, which reads as Agent |
   | Admitted | 待启动 | A job that starts at the next tick. Do not use 获准, which reads as approved (审批) |
   | Suspended run | 等你处理 | A run that waits on you in Runs. Keep 挂起 for a hold (`agents.booth.holds`) |
   | Backing off | {minutes} 分钟后重试 | The engine waits, then retries |

   The key `agents.lane.blocked` shows the state label `Blocked` exactly.

   The `review.*`, `inFlight.*` and `merged.*` keys of `client/i18n/zh-CN/for-you.ts` follow these terms. No key of that batch is a new label reference, so `labelNames` does not change. The `kit.decision.*` and `kit.forYou.reason.held*` keys read 挂起. The held state reads 已挂起 in `inFlight.stage.held` and `needsYou.item.held`, so the For you view shows one term.

   The `kit.decision.*` keys follow these terms. Option labels use two to four characters. A label keeps more only when it holds a placeholder, such as `解除阻塞并移至 {state}`, or when a shorter form loses who acts or reads as another action, such as `我来更新分支` and `关闭（未计划）`. The decision cards keep the role words (verifier, reviewer, implementer, worker, planner) in English in every key, so `补跑 reviewer` and `重跑 {role}` match. The decision keys that name a label (Blocked, Triage, Ready, PendingReview, Manual) are all in `labelNames`.
4. **Preserve technical text.** Keep commands and CLI flags such as `apm-flow engine quiesce --wait`.
   Keep environment variables such as `APM_CONFIG_HOME`, API fields such as `stateLabels` and shortcuts such as `Ctrl+Enter`.
   Preserve paths, placeholders, brand names (Paseo, GitHub, APM) and the glossary terms AI, Agent, For you, PR and Rebase.
   Follow the [label rules](../workflow/spec/labels.md) for literal and runtime names.
   Keep `Backlog`, `Triage`, `Ready`, `Working`, `DesignReview`, `PendingReview`, `Blocked`,
   `Explore`, `Design`, `Manual`, `Epic` and `Epic:Parked` exactly as written.
   Keep the full names for `Priority:*`, `Size:*`, `Area:*`, `Verdict:*`, `Source:*` and repository labels.
   Use the actual suffix in place of `*`. Keep `PendingPick` only in historical quotes. The current name is `Ready`.
   Translate ordinary words such as ready in 草稿已就绪 and design in 评审设计.
   Add each corrected label reference to `labelNames` in `test/i18n-zh-CN.test.ts` in the same change.
   Add a plain word that looks like a label, such as the manual schedule `followUp.schedule.manual`, to the ordinary-word test in the same file.

   In Tasks, check `tasks.column.*` in the column, card and picker.
   In `tasks.blocked.title` and `tasks.blockedPreview.a11y`, describe the block. A repository can use a label such as `OnHold`.
   Use 变更状态 for `tasks.card.move` and `tasks.move.title`.
   Check the busy text and accessible name in `tasks.card.moving` and `tasks.card.moveA11y`.
   Test both `tasks.move.failed*` messages. Only `failedBack` gives the restored state.
   Test the destination in `tasks.reply.unblockA11y` and `tasks.reply.doneMoved` with a custom name.
5. **Covered prefixes.** The audit covers `followUp.*` and `supervisor.*` in `client/i18n/zh-CN/for-you.ts`.
   No key of these prefixes names a GitHub label, so none has a `labelNames` entry.

The guide covers `brief.*` and `requests.*`. In history, use 已等待 for each completed wait with a duration.
Use the same form for maintainer waits, for example 已等待你的批准.
In permission lines, put a verb after `{who}`. Use 允许了一次, 设为始终允许 or 拒绝了.
In requests, write a busy state as the X中 form (重新生成中, 关闭中, 清除中, 重试中, 提交中), with the same term in the row and in the preview.
In the drafting agent button, write 思考强度 and a space before the inserted thinking level.
In requests, use 关闭提示 to dismiss a notification and 关闭 to close an issue.

Reviewed batches:

- **Board navigation and summaries (#2290).** The `shell.*`, `sidebar.*`, `board.*`, `docs.*` and `kept.*` keys in `client/i18n/zh-CN/shell.ts`. It also covers the client keys `kit.more`, `kit.ghSignedOut`, `kit.checkAgain`, `kit.copyCommand`, `kit.loadFailed` and `kit.closeA11y`.
- **Needs you cards.** The `needsYou.*` keys in `client/i18n/zh-CN/for-you.ts` follow these rules. No `needsYou.*` value names a workflow label, so `labelNames` has no entry for it.
  The view name Needs you is 需要你 in the title, the filter label and the sidebar. Keep `worker` in English, as the shared kit text does.
  Write 权限 broker for the permission broker. A test in `test/i18n-zh-CN.test.ts` checks these terms.
  The test also fails when any zh-CN value uses the old name 待你处理 for the view. That includes the three `review.act.*` failure messages and `supervisor.outbox.needs`.
- **Shared actions and notices.** The `kit.cards.*`, `kit.waiting.*`, `kit.forYou.reason.*`, `kit.notify.*`, `kit.server.*` and `kit.sample.*` keys follow these terms. A test in `test/i18n-zh-CN.test.ts` fails when a value of these groups uses 搁置, 您, 检出副本, or an English `engine`, `tick`, `implementer`, `run`, `supervisor` or `provider`.
  - `kit.sample.*` has no board use. Only tests read it, and it does not change. `kit.cards.engineError` passes the CLI text through.
  - `kit.forYou.reason.blocked` and `kit.notify.issue.blocked.title` describe the state in words (已阻塞), as `tasks.blocked.title` does, because a repository can rename the state label. No value of this batch names a workflow label, so `labelNames` does not change. `kit.cards.action.ready` already has its entry.
  - The held state reads 挂起 in all kit keys and in `needsYou.item.held` and `inFlight.stage.held`.
- **Common controls and board settings.** The `common.*`, `i18n.*`, `about.*`, `settings.board.*`, `settings.web.*`, `settings.notifications.*`, `settings.about.*`, `settings.language.*` and `settings.legacyImport.*` keys. No key in this batch names a workflow label. The label names that the About view shows (`settings.about.unblockTo`, `settings.about.landIn`) are runtime values, and the view shows them as GitHub does.
  - A `{what}` placeholder takes a space on each side in `common.retryWhat` and `common.loadFailed`, because the value can be Latin text such as a provider name.
  - A button state uses the short form (`common.saving` is 保存中). A hint or error is a full sentence that ends with 。.
- **Engine controls.** The `engine.*` keys of `client/i18n/zh-CN/apm.ts`: the APM panel, the engine control menu, providers, supervisor mode, non-blocking control and GitHub status. Use 停用, 收尾 and 停止领取 as in the glossary. Do not use slang such as 不接新活 or the word 排空. `engine.pause.intro.noNew` is the only key that names workflow labels (`Ready`, `Backlog`), and `labelNames` checks it.
  - The engine button shows the state with `engine.control.noNewState` (暂停领取, with the hint `engine.control.noNewStateHint`: 进行中的工作会继续) and `engine.control.draining` (正在收尾). The menu row, sheet title and confirm button use the action form (停止领取, 收尾).
  - The shared state words in `shared/i18n/catalogs/zh-CN.mjs` (`kit.panel.status.state.no-new`, `kit.panel.status.header.noNew`, `kit.panel.status.state.stopped`) use the glossary terms 停止领取, 收尾 and 停用.
  - The sidebar engine tile (`sidebar.engine.*`, shown by `engineOf` in `client/sidebarView.ts`) shows the state of the engine, not a switch. It reads 已启用 and 已停用, and `sidebar.engine.someOn` reads `{running}/{repos} 已启用`. 关闭 stays for a notification channel that is off.

#### Coverage record (#2303)

Each key group has a batch issue of epic #2283. `batchCoverage` in `test/i18n-zh-CN.test.ts` holds the same list, and a test fails when a group has no entry. Add a new group to both places. A test also fails when any zh-CN value uses 搁置 or 配置档案.

| Key group | Part file | Batch issue |
|---|---|---|
| `settings.*` | `settings.ts` | #2292 (board), #2293 (APM configuration and permissions), #2294 (Live updates) |
| `common.*`, `i18n.*`, `about.*` | `settings.ts` | #2292 |
| `needsYou.*` | `for-you.ts` | #2295 |
| `review.*`, `inFlight.*`, `merged.*` | `for-you.ts` | #2296 |
| `supervisor.*`, `followUp.*` | `for-you.ts` | #2297 |
| `tasks.*` | `tasks.ts` | #2288 |
| `brief.*`, `requests.*` | `tasks.ts` | #2289 |
| `engine.*` | `apm.ts` | #2298 |
| `runs.*`, `agents.*` | `apm.ts` | #2299 |
| `stats.*` | `shell.ts` | #2291 |
| `shell.*`, `sidebar.*`, `docs.*`, `board.*`, `kept.*`, client `kit.<name>` | `shell.ts` | #2290 |
| `kit.decision.*` | shared catalog | #2300 |
| `kit.followUpMissing.*` | shared catalog | #2492 |
| `kit.panel.*` | shared catalog | #2301 |
| `kit.cards.*`, `kit.waiting.*`, `kit.forYou.*`, `kit.notify.*`, `kit.server.*`, `kit.sample.*` | shared catalog | #2302 |

The rules for all batches are in #2287.

#### Catalogs and lookup

`client/i18n/` is the only i18n module of the board. Client code gets each string by a key from the catalog of the active language. The default language is English (`en`).

- **Catalog format**: Each language has one TypeScript file in `client/i18n/catalogs/`, named by the language tag (`en.ts`, `zh-CN.ts`). The file default-exports `{ meta: { tag, name }, messages }`. `name` is the name of the language in that language, for example `English`. A message is a string or a plural object `{ zero?, one?, two?, few?, many?, other }`. `other` is required. The catalog is a TypeScript file and not JSON, because the Paseo build of `client/` takes only relative TypeScript imports.
- **Add a key**: Add it to `client/i18n/catalogs/en.ts` first. English is the source of `MessageKey`. Then call `const t = useT()` in a component and `t("the.key")` from it. Do not call the plain `t` in a component, or in a constant at module level: it reads the language once and does not render again when the language changes. Keep the key in the constant and translate it during render. Use the plain `t` only for code outside React. Add the key to each other catalog in the same change. `test/i18n.test.ts` fails when a catalog lacks a key of English.
- **Add a language**: Add the catalog file, typed as `Catalog` (`Partial<Record<MessageKey, Message>>` for `messages`), and add one entry to the list in `client/i18n/catalogs/index.ts`. The lookup and the views do not change. The catalog must have every key of English and no other key. Typecheck refuses a key that English does not have. `test/i18n.test.ts` fails when a file in the folder is not in the list, when a catalog lacks a key of English, and when a catalog has a key that English lacks.
- **Simplified Chinese (`zh-CN`)**: `client/i18n/catalogs/index.ts` registers `client/i18n/catalogs/zh-CN.ts` in `CATALOGS` with `meta: { tag: "zh-CN", name: "简体中文" }`. Five part files under `client/i18n/zh-CN/` (`settings.ts`, `for-you.ts`, `tasks.ts`, `apm.ts`, `shell.ts`) hold its client messages, one file per prefix group. `catalogs/zh-CN.ts` combines the five parts with spread. `mergeSharedCatalogs` then adds the shared `kit.*` keys from `shared/i18n/catalogs/zh-CN.mjs`. `test/i18n-zh-CN.test.ts` checks prefix ownership, placeholders, glossary terms and completeness.
- **Values and plurals**: `{name}` in a message takes `values.name`. A value that is not given stays visible as `{name}`. For a plural message, `values.count` chooses the form with `Intl.PluralRules` of the language. A form that is missing falls back to `other`. A runtime without `Intl.PluralRules` uses `one` for 1 and `other` for all other counts.
- **Fallback**: For a key, the lookup tries the exact tag (`zh-CN`), the base language (`zh`), the first regional catalog of that base language (`zh-TW` gets `zh-CN` when only `zh-CN` exists), then English. A key that no catalog has gives the key. `setLanguage` with an unknown tag selects English. A tag in a catalog must be canonical (`zh-CN`, not `zh_CN`), and a test checks this. The English fallback is a safety net at run time. The test in `test/i18n.test.ts` keeps each catalog complete, so the fallback does not show in a released board.
- **Language and hook**: `getLanguage`, `setLanguage` and `availableLanguages` act on one store. `useT()` renders the component again when the language changes, with no reload.
- **Language at start**: `useBoardLanguage` (`client/language.ts`, called in `client/Screen.tsx`) reads `apm.preferences.get` once and calls `setLanguage` with the stored tag. With no stored tag, or a failed read, the board stays in English. The **Language** row in Settings saves with `apm.preferences.set`, then calls `setLanguage`. The store is `report.language` in `settings.yml` of the config home (`server/preferences.mjs`, written with `editSettings` under the settings lock). While the old `preferences.json` exists, the module reads it alone (the order of the `host` layer) and keeps its `language` in step. The config resolver reads only the old file through `readPreferencesFile`.
- **Glossary**: `client/i18n/glossary.ts` lists the terms that stay in English in every language: `AI`, `Agent`, `For you`, `PR` and `Rebase`. Add a term there, not in a catalog. `keptTermsIn(text)` returns the glossary terms that occur in a text as whole words. A word boundary is any character that is not a Latin letter, a digit or `_`. So `打开PR` has the term `PR`, and `PRAISE` does not. `test/i18n.test.ts` fails when a translated value drops a term that the English value has. For a plural value, the test compares each form with the English form of the same name, or with the English `other` form.
- **Engine text**: The engine and the board server attach a message `{ key, vars }` to text that the board shows. Shared catalogs in `shared/i18n/catalogs/` (`en.mjs`, `zh-CN.mjs`, each with a `.d.mts`) hold these keys under the `kit.*` namespace. Decision cards use `kit.decision.*` as the first namespace. Each value is a string or a plural object, with the same shape as `client/i18n/catalogs/en.ts`. Node renders a message with `renderMessage(tag, msg, fallback)` from `shared/i18n/render.mjs`. Both Node and `client/i18n/index.ts` use the same lookup core, fallback order and plural rule. `renderMessage` returns `fallback` when `msg` is missing, when `msg.key` is not a string, or when no catalog has the key. `client/i18n/catalogs/index.ts` merges the shared messages into each client catalog with the same tag, so `t` and `useT` render `kit.*` keys too. On the client, call `t.message(msg, fallback)` from `useT()` (or `t.message` outside React) to render an engine `{ key, vars }` message. It returns `fallback` when `msg` is missing or the client catalog lacks the key. A shared tag with no client catalog adds no language to `availableLanguages()`. To add a key, add it to `shared/i18n/catalogs/en.mjs` and `en.d.mts` first, then add it to each other shared catalog and its `.d.mts`. Typecheck refuses a key in `zh-CN.d.mts` that English lacks. `test/i18n-shared.test.ts` checks that each `.d.mts` key list matches its `.mjs` file and keeps the glossary terms. Each For you item and In flight row carries `reasonMsg` next to `reason`, with a `kit.forYou.reason.*` key. The `mergeHold` item has no `reasonMsg` when its reason is the free text of the hold. The CLI status output reads only `reason` and stays English.
  - **Translate object**: `shared/panel.ts` (engine status words, header, holds, runtime and run details under `kit.panel.status.*`, `kit.panel.holds.*` and `kit.panel.runs.*`) and `shared/run-pill.ts` use a third pattern. The helper takes an optional `Translate` as its last parameter (`{ message(msg, fallback) }` from `shared/i18n/render.mjs`). The default is `ENGLISH`, which returns the English fallback. Each helper builds its English text first. It sends the message with the parts already rendered with the same `Translate`. The client passes `t` from `useT()`, which has the same `message` method. A pure client module takes `t` as a parameter. Do not remove " ago" from a helper result. Use `age()` for an age with no "ago". The **Shared helper** bullet below gives the other two patterns, with `tr` in `shared/cards.ts`.
  - **Result messages**: A result of `server/apm.ts` that the board server writes itself has two fields. `message` holds the English text. `msg` holds `{ key, vars }` under `kit.server.*`. The client shows the result with `t.message(r.msg, r.message)`. A result that carries the last output line of the CLI has no `msg`, and the board shows that line as the CLI wrote it.
  - **Errors**: `server/apm.ts` throws its own errors with the local `fail(key, vars, english)` helper. The helper renders the error on Node with `renderMessage(language, msg, english)`. The board language comes from `ApmDeps.language()`. `index.server.ts` sets it to `readPreferences(process.env).language`. A missing or invalid preferences file gives `null`, and `null` gives English. Text from the CLI (the `admit` reasons, `refusalOf` and `changeErrors`) stays as the CLI or the shared helper wrote it.
- **Shared helper**: A helper in `shared/` that builds text for the board uses one of two patterns. In the first pattern, the helper returns its English text with a typed `msg` (`{ key, vars }`) and a kind. `startWorkRefusal` in `shared/cards.ts` does this: each reason has a `kind`, its English `text` and its `msg`. In the second pattern, the helper takes an optional `tr` (type `Tr` in `shared/i18n/tr.ts`) and renders its text with it. The default `tr` renders English from the shared catalog. `pausedLine` and `issueWaiting` do this. Code never reads display text to decide anything. For example, the chip kind of a refusal in `shared/waiting.ts` comes from the `kind` of each reason, and not from its words. The client passes `t.message` from `useT()` as `tr`. The label of an action keeps its English `label`. A key map (`PRIMARY_ACTION_KEYS`, `SHEET_ACTION_KEYS`) gives the catalog key, and the view shows `t.message({ key }, label)`.
- **No literal text (`apm/no-ui-literal`)**: In `client/` (not `client/i18n/`) and in `index.client.tsx`, the rule reports these literals:
  - JSX text that has a letter.
  - A string or template literal that has a letter, in a JSX child expression (`<p>{c ? "Saved" : "Failed"}</p>`).
  - A string or template literal that has a letter, as the value of a JSX prop, an object property or a parameter default named `title`, `label`, `placeholder`, `accessibilityLabel`, `a11y`, `hint`, `text`, `message`, `summary`, `detail`, `description`, `body`, `subtitle`, `caption`, `confirmLabel`, `cancelLabel`, `retryLabel`, `emptyText`, `tooltip`, `what`, `refText` or `action`.
  - A string or template literal of two or more words that a function returns (a `return` or an arrow function body).

  The rule reads each branch of a conditional or logical expression, and each literal inside a `${…}` part of a template. In a template, a `${…}` part counts as a word when a space or a mark sets it apart from the letters (`${who} recommends`, `Approved #${n}`). It does not count when it is glued to a letter (`${m}m`, `d:${id}`). The rule does not report a `t("key")` call, an import or export source, an object key, an operand of a comparison or `case`, or a TypeScript literal type. It also skips SVG or HTML markup, a hex colour and SVG path data. The fix is a key in the catalog. A literal that must stay gets `// eslint-disable-line apm/no-ui-literal -- <reason>`. The rule has no recorded suppression: fix a new hit with a catalog key. A component uses `useT()`. A pure helper takes `t: Translate` as a parameter, or returns a `MessageKey`. A module-level constant holds a `MessageKey`, never the text. Only `index.client.tsx` calls the plain `t` outside React. The new English keys of the Stats, Docs and shell views are in `client/i18n/shell-messages.ts`, which `client/i18n/catalogs/en.ts` spreads.

### Run trace

`npm run trace` runs six fixed scenarios through engine `tick` on the memory backend with a fixed clock and run-id sequence (`setIdSource` in `workflow/lib/engine/store.mjs`) and writes `.apm/tmp/trace/trace.jsonl`:

1. Implementer start and handover with a permission wait.
2. Verifier pass.
3. Verifier fail (implementer receives the next turn).
4. Broker decisions (allow, deny, escalate).
5. Hand-back handling.
6. Worktree confinement (`run.confine` and written provider settings).

Paths and process ids are normalized for deterministic output. `test/workflow-engine-trace.test.mjs` asserts determinism and equality against `test/fixtures/engine-trace.jsonl`. Run `npm run trace -- --update` when engine behavior changes intentionally, and `npm run trace -- --ref origin/main [--out <dir>]` to generate `trace.base.jsonl` and `trace.diff` for PR verification on `workflow/lib/engine/**` or `workflow/lib/broker*.mjs`. `--ref` extracts every folder that the engine reads (`TRACE_PATHS` in `scripts/trace/scenarios.mjs`, `skills/` included), so a tree and its ref with the same engine code give the same trace.

### Screenshots

`npm run screenshots` renders the board client in Chrome on fixture data and writes PNG files to `.apm/tmp/shots`. The header of `scripts/screenshots/run.mjs` lists the options. Use `--ref <git ref>` to make Before images from a base commit, with no second checkout:

```sh
npm run screenshots -- --views agents --ref origin/main --out .apm/tmp/before
```

`--ref` works for every view. The board views use `client/` and `shared/` of the ref with the harness and fixtures of this checkout. The Agents page (`--views agents` and `--frames agents`) uses `client/`, `shared/` and `scripts/screenshots/` of the ref, so the ref's client gets the fixtures that fit it. A `--states` value that the ref does not know exits with code 1. The default list skips such states and prints one line for them. A ref with no `agents-harness.tsx` exits with code 1.

A change to `scripts/screenshots/**` cannot use `--ref`, because `--ref` runs the harness of this checkout. For this case, make a checkout of the base in `.apm/tmp/base-tree` and install its dependencies. Then make the Before images with this command:

```sh
npm --prefix .apm/tmp/base-tree run screenshots -- --views settings-add --out ../before
```

The script of the base checkout resolves `--out` from the base checkout. The value `../before` writes the images to `.apm/tmp/before` of the worktree. The repository permission rule for the implementer allows only this form. The directory must be `.apm/tmp/base-tree`. The script name must be `screenshots`, and `--` must follow it. Any other `npm` command still asks.

Use `--lang <tag>` (a canonical BCP 47 tag such as `zh-CN`) to render the board in another language. The script rejects a non-canonical tag and exits with code 1. The tag sets the board language before the first render in both `harness.tsx` (views, sidebar, frames and `apm.preferences.get`) and `agents-harness.tsx`. Without `--lang`, the shots stay in English.

Three views show parts of For you that the default `reviews` shot does not show. Each view opens For you on a fresh page. If the section is collapsed, the view expands it. Then the view scrolls the section header to the top. A section, its collapse control or its first row that is not on the page makes the run exit with code 1.

| View | Shot | Feature-map names in the caption |
|---|---|---|
| `in-flight` | `in-flight-<size>-<theme>.png` shows the stage chip of each row. | `In flight`, `In flight row` |
| `recently-merged` | `recently-merged-<size>-<theme>.png` shows the Follow-up action and the pager. | `Recently merged`, `Recently merged row`, `Recently merged pager` |
| `review-sheet` | `review-sheet-<size>-<theme>.png` shows the sheet actions Open PR, Revise and Approve. | `Review sheet` |
| `review-sheet-images` | `review-sheet-images-<size>-<theme>.png` shows the sheet scrolled to its Images thumbnails. | `Review sheet images` |
| `review-sheet-viewer` | `review-sheet-viewer-<size>-<theme>.png` shows the image viewer open on the first image. | `Image viewer` |

The `--frames` names and fixed step sequences live in `scripts/screenshots/frames.json`, and `scripts/screenshots/frames.mjs` validates and runs them. `scripts/screenshots/frames.json` is pure data and is not a core contract file, while `scripts/screenshots/*.mjs` stay core contract files. The capture gate still compares `scripts/screenshots/frames.json` with `repo-base` as part of `scripts/screenshots`.

The steps that open each `--views` view live in `scripts/screenshots/views.json`. `scripts/screenshots/views.mjs` validates and runs them. The file has the form `{"v":1,"views":{"<name>":{…}}}`. Each view has these fields:

- `page`: always `board`.
- `fresh` (optional): reload the page before the steps.
- `resetAfter` (optional): reload the page after the shot.
- `builtin` (optional): one name from a closed list. The builtin runs first, in `run.mjs`.
- `steps` (optional): the data steps. They run after the builtin. A view sets `builtin`, `steps` or both.

The builtins are `apm-config` (the opener chain), `in-flight` and `recently-merged` (section and row checks), `review-sheet-images` and `review-sheet-viewer` (open the sheet, then show the images). The views `agents` and `sidebar` are separate pages and are not in the file. The `--check` options also stay in code.

Views and frames use one closed set of step kinds, from `frames.mjs`. The kinds are `shoot`, `wait`, `press`, `tab`, `clickRole`, `scrollRole`, `clickLabel`, `waitLabel`, `fillLabel`, `clickText`, `scrollLabel`, `holdButton`, `ensureNewRequest`, `harnessNext`, `reload`, `require`, `ifPresent` and `sheetWidth`. Each kind has a closed set of keys and bounded values. These rules apply:

- A label, a name or a text is a matcher: literal `text` or a translated `i18n` key with a fallback. A matcher can use one placeholder (`slots`). A matcher `{"anyOf":[…]}` joins two to four matchers.
- `require` waits for a control. When the control is missing, it adds a failure that names the view, the size and the theme, and the run goes on. The run then exits with code 1.
- `ifPresent` runs its `then` steps when the control is present (or visible, with `visible`). Otherwise it runs its `else` steps. It nests at most two levels.
- `sheetWidth` sets the dialog width of the current size. The data gives no width.
- A view refuses `shoot` and `holdButton`. `run.mjs` takes the one picture of a view. A frame can use both.
- The steps of one view or frame are at most 50 in total. The steps in `then` and `else` lists count.
- An optional click in a view waits up to 3 seconds for a control that shows late, and then skips it. An optional click in a frame skips at once when the control is not there.
- The step key `whenScenario` limits a step to one `--scenarios` name.
- No step kind navigates to a URL, runs `evaluate`, or uses a file, the network or a process. An unknown kind or key makes the run exit with code 1 before the browser starts. An unknown `--views` name also exits with code 1 and lists the known names.

A view that needs only these step kinds is a change to `views.json` alone. `scripts/screenshots/views.json` is pure data and is not a core contract file, while `scripts/screenshots/*.mjs` stay core contract files. The capture gate still compares `scripts/screenshots/views.json` with `repo-base` as part of `scripts/screenshots`. A view that needs logic that the step kinds cannot express stays a builtin in `run.mjs`.

`--frames image-viewer` films the viewer: open, Next, Zoom in, 100% and Escape. It also checks that Escape closes only the viewer, that focus returns to the thumbnail, and that the sheet keeps its scroll position. A failed check fails the run.

`--frames in-flight-details` films the expand control of In flight row #63: the details open, then close. Add `--motion reduce` to film the fade without the move.

`--frames provider-state` films the state indicator of the `qwen` card on the Machine page: the tooltip opens on a press, then closes on Escape. The machine fixture has a provider card for each state of [design.md 15.2](design.md#152-state-indicator). Add `--motion reduce` to film the tooltip without the fade and the rise. With `--ref origin/main`, a base without the indicator skips the press, so the frames are the Before of the same cards.

Make the three shots with this command. Add `--lang zh-CN` for the Chinese shots and `--ref origin/main --out .apm/tmp/before` for the Before shots:

```sh
npm run screenshots -- --views in-flight,recently-merged,review-sheet
```

The default fixture has In flight rows in several stages and three merged rows, so the pager has an older page.

`--frames exit-ship` and `--frames exit-plan` film the two lane exits of the Agents line as numbered frames. The page moves the line one step after the first frame: crate 223 ships, or crate 214 finishes Plan (the page states `live` and `planned-shut`). Add `--motion reduce` to film the plain state change.

An Agents shot waits until the line has settled: it reads every labelled element every 150 ms and takes the shot after three equal readings in a row (`scripts/screenshots/settle.mjs`). Two runs of the same tree thus give the same crate places. Only the bob of a robot can differ. A line that does not settle in 8 seconds stops the run with an error that names the entries that still change.

### Tab open benchmark

`npm run bench:tabs` measures how long each board tab takes to get the data for its first content. The command runs the board server read path against a real local checkout and its engine state. The read path is `createApm` with the warm worker, `board.ts`, `createStats`, `createDocs` and the line reader. The command does not use Paseo or the client. The script imports nothing from `@getpaseo/plugin`. The server modules that it loads can import that package.

```sh
npm run bench:tabs -- --ref origin/main
```

- `--runs <n>` sets the number of runs for each tab. The default is 5.
- `--ref <git ref>` runs the same reads on that commit. The command makes a temporary worktree under `.apm/tmp/`, runs the server modules and `bin/apm-flow.mjs` of that commit in it, and removes the worktree at the end. The table then shows before (the ref) and after (the tree). A read that the ref does not have is `n/a`.
- `--repo <owner/name>` selects the repository. The command finds its checkout in the repository registry (`apm-flow repos`). Without this option, the command uses the origin of the current checkout.
- `--tabs <a,b>` limits the run to the named tabs: `Shell`, `For you`, `Tasks`, `Agents`, `APM`, `Stats`, `Docs`, `APM config`, `APM permissions`, `About`.
- `--out <dir>` sets the output directory. The default is `.apm/tmp/bench-tabs`. The command writes `tabs.md` (the Markdown table) and `tabs.json` (the same data with the machine, the Node version and the commits).
- `--identity <auto|person|app>` selects the GitHub identity that runs the reads. In an agent session, `gh` signs in as the GitHub App, and `whoami` and `boardPrs` fail with HTTP 403. The default `auto` uses the `gh` login of the person when the session would use the App wrapper and a personal login is available. If no personal login is available, `auto` uses the App. In a shell with no App wrapper, `auto` uses the person. `person` always uses the personal login. `app` always uses the App wrapper. The header of the output names the identity (`person` or `App`). `tabs.json` records it as `meta.identity`. The command never writes a login or a token.

The tab time is the time until the slowest read of the tab has its first value. A subscription has its first value at its first pushed event. An RPC has its value when it resolves. The `Shell` row is the reads that stay open on every tab: the status and inbox subscriptions of `RepoEnginesProvider` (selected repository only), the sidebar and `whoami`. For you, Tasks and Agents add the runs and runtime subscriptions. `test/board-tab-reads.test.ts` checks the client source against this list.

Three rows time the settings pages. The `APM config` row times `configGet`, the read of the APM config page. This read carries no permission lists. The `APM permissions` row times `permissionsGet`, the read that the permission panel starts when it opens. The `About` row times `repoWorkflows`. The handler keeps the workflow cache (60 seconds). A cold open includes one `gh api` read of `.github/apm/config.yml`. If that file is absent, it reads the old path `.github/apm.example.yml` with a warning. A warm open makes no `gh` call. A ref from before `readWorkflows` cleared the cache on each open, so its About time includes that read on each open. The Settings screen itself starts only `requestProviders`. The always-open `requestsFeed` is also not timed. Both need a Paseo connection, which the script does not start. `NOT_TIMED` in `reads.mjs` lists them with the reason.

Each read starts as the board starts it. The checkout is found on every read, and the plugin warm-up reads (`warmListReads`) start when the session opens.

The Tasks tab also has a first-content time under the table. It is the time of `boardIssuePreview` (the local issue preview). A ref that has no `boardIssuePreview` is timed by `boardIssues`, so a `--ref` run compares the first cards of each side. All reads of the tab still run and count in the tab time.

The command also measures the size of each answer. For each RPC read, it counts the bytes of the answer. For each subscription, it counts the bytes of the first pushed event. A size is the UTF-8 length of `JSON.stringify` of the value. A value with no JSON text counts 0 bytes. The harness returns the shape that the handler in `index.server.ts` sends. The handlers of `whoami`, `boardPrs`, `boardIssues` and `docsList` change the server answer, and the harness builds the same shape. The size is the JSON text only. It has no transport framing and no later pushes. The child process counts the bytes after all reads of a pass have their time, so the count does not change a timing.

`tabs.md` has a Bytes table after the timing table. Each tab has one `total` row and one row for each read. The label of a read is `answer` (an RPC) or `first event` (a subscription). The `total` row is the sum of the cold bytes of the reads of the tab. A size below 1024 bytes shows in `B`. A larger size shows in `KB` with one decimal. A read that returns no bytes shows `–`. With `--ref`, the table has before, after and change columns. The change shows the difference and its percent. A tab or read that the ref does not have is `n/a` before.

`tabs.json` has the same data. Each entry of `reads` has `bytes`, the median over the runs of the cold bytes of that read. Each tab summary has `bytes`, the median over the runs of the sum of the cold bytes of its reads. A value is `null` when no run gave bytes.

- **Cold**: a new process. The warm worker and all caches are empty. Every run starts a new process, and the table shows the median. For Stats, cold means a new process with the saved read of the board on disk (`board-stats/` in the state base), as after a board server restart. The first open on a machine with no saved read waits for the CLI, so run the benchmark twice and use the second table. A `--ref` from before the saved read has none, so it shows the time of the CLI read.
- **Warm**: the second open of the same tab in the same process. The worker and the caches are filled.

The benchmark times the server read path only. To time the whole open on a real board, read **Tab opens** in Settings › About (docs/board.md "Tab opens"). The client records each open in `client/tab-timings.ts`: the round trip of each read (`timeRpc` in `client/useTabTiming.ts`), the first push of each subscription (`trackTiming` in `useBoardSubscription`) and the render time to the first drawn content (`useTabFirstContent`). A new tab or a new read must call `useTabFirstContent` and, for a read of the open, `timeRpc` with the views that wait for it (`ALL_VIEWS` in `client/tab-timings.ts` names every view). A feed that the shell keeps for every view names none. `test/tab-timings.test.ts` checks the store and the wiring. For real board data over days, run `apm-flow stats --tabs`: it prints the log that the board server keeps (docs/board.md "Tab opens").

A read that needs GitHub and fails because of the network or the sign-in is `skipped`, and the command still exits 0. A read that fails for another reason makes the command exit 1. A `*` in the table marks a tab with a skipped, `n/a` or failed read, a failed run, or a warning. The lines under the table give the reason. The tab time then covers the other reads of the tab. A run that crashes or times out is left out of the median and named in a warning. A tab is failed only when no run gave a result. If a worker read leaves no live warm worker, the reads went through the one-run CLI fallback. A warning then says so, because warm is not a warm worker. An interrupted run (Ctrl-C) ends its child processes and removes the `--ref` worktree.

`scripts/bench-tabs/reads.mjs` is the one list of the reads that each tab starts. Each entry names the client file that holds the read. `test/bench-tabs.test.mjs` checks the entries against the client. When a tab starts a different read, change `reads.mjs` and `harness.ts` in the same change. `harness.ts` copies the wiring of `index.server.ts`, so also change it when that wiring changes. Timings are noisy when other work runs on the machine, so compare runs of one session.

### Delivery snapshot

`npm run eva:snapshot` reads the engine state directory and prints one JSON snapshot to stdout. The command is offline and read-only. It reads the run records, the decision records, the `merged` events, the `implementer.event` records, the allowlisted intervention events and the broker permission events of one fixed UTC window. The permission events go to `permissionEvents`, without command text, file paths or free-text rules ([spec](../workflow/spec/report.md#delivery-snapshot)). It makes no GitHub call. It never migrates or writes the state directory. Later Eva scripts read the snapshot and do not read the engine state.

```sh
npm run eva:snapshot -- --since 2026-12-01T00:00:00Z --until 2026-12-08T00:00:00Z > .apm/tmp/snapshot.json
```

- `--since` and `--until` are required ISO instants with a time zone. The window is half open: `[since, until)`. `--until` is the cutoff. The command never uses the current time.
- `--state-dir` names the state directory. The default is the state directory of the current repository. The command does not create it.
- `--max-bytes` (default 256 MiB), `--max-file-bytes` (default 8 MiB) and `--max-records` (default 500,000) set the read limits. The reader checks the size of a file before it reads the file.
- `--repo <owner/name>` sets the `repo` field. The default is `null`.

The command reads runs from `runs/<YYYY-MM-DD>/*.json` and from `runs/archive/<YYYY-MM-DD>.json` for the days of the window and lookback. The engine packs old ended runs into the archive files. Each archived run uses one unit of the record budget. When a run is in a day file and in an archive, the record with the newer `times.updated` stays. On equal `times.updated`, the day file stays.

The `coverage` object counts `missing`, `invalid`, `truncated` and `afterCutoff` input for runs, events and decisions. The snapshot contains no free text and no absolute path. [Delivery snapshot](../workflow/spec/report.md#delivery-snapshot) gives the format. `test/eva-snapshot.test.mjs` tests the reader.

### Run budget

`scripts/eva/run.mjs` exports `runCollectors`. It runs in-process Eva collectors under one budget. The defaults are:

- `maxBytes`: 256 MiB (`268435456` bytes) across all files.
- `maxFileBytes`: 8 MiB (`8388608` bytes) for one file.
- `maxRecords`: 500,000 records.
- `maxElapsedMs`: 300,000 ms (5 minutes).
- `maxConcurrency`: 4 collectors at once.
- `maxOutputBytes`: 8 MiB (`8388608` bytes) for `report.json`.

Pass the same budget to `readSnapshot` and to `runCollectors` to share it. The harness checks the budget before it starts each worker. It aborts only the workers it started. It writes only to `.apm/eva/` and to `.apm/tmp/eva/<run>/`. It removes the scratch directory at the end.

A complete run replaces `.apm/eva/report.json` in one atomic rename. An incomplete run keeps the old `report.json` and writes `.apm/eva/incomplete.json` with `coverage.complete: false` and a reason for each collector. A collector can list `dependsOn` ids of earlier collectors. It starts after they end and reads their results in `ctx.results`. The run is offline and has no command of its own: [Offline report](#offline-report) uses it. [Run budget](../workflow/spec/report.md#run-budget) gives the details. `test/eva-run.test.mjs` tests the harness with fixtures in a temporary directory.

### Delivery sample

`scripts/eva/sample.mjs` defines the record that an Eva detector emits after it reads a snapshot. It exports `validateSample`, `parseSample`, `serializeSample`, `sampleId` and `SAMPLE_VERSION`. It is a library for later scripts and has no command. [Delivery sample](../workflow/spec/report.md#delivery-sample) gives the format, the identity rule and the compatibility rules. `test/eva-sample.test.mjs` tests the module.

### Sample history

`scripts/eva/history.mjs` keeps delivery samples and one checkpoint for each source in `.apm/eva/history/`. Git ignores this directory. It is a library for later scripts and has no command.

- `openHistory({ dir, retentionDays = 90, maxStoreBytes = 64 MiB, now })` returns `{ checkpoint(source, expect), commit(source, samples, nextCheckpoint), samples({ source, since, until }), prune(), close() }`. Call `close()` to release the writer lock.
- `readIncremental(files, checkpoint, { readFrom, take })` reads only the new complete lines of the input files. It uses the shared budget of the run (`ctx.readFrom` and `ctx.take`, or `createBudget`). It returns `{ records, next, coverage }`.
- A run calls `checkpoint`, then `readIncremental`, then `commit` with the samples and `next`.

To clean up, delete `.apm/eva/history/`, or delete the two files of one source (`samples/<source>.jsonl` and `checkpoints/<source>.json`). The next run rebuilds from the inputs that are available. Input that the engine already removed cannot come back.

[Sample history](../workflow/spec/report.md#sample-history) gives the layout, the commit order, the checkpoint format, the reset rules and the retention. `test/eva-history.test.mjs` tests the module with fixtures in a temporary directory.

### Local link samples

`scripts/eva/doc-links.mjs` scans relative Markdown file links in `docs/` and `workflow/spec/` at one fixed git revision. It exports `scanLinks`, `docLinksCollector` and `extractLinks`. The detector runs offline under `runCollectors`. It emits a delivery sample for each missing local target. [Local link samples](../workflow/spec/report.md#local-link-samples) gives the parser, path, sample and budget rules. `test/eva-doc-links.test.mjs` tests the module.

### Coverage gaps

`scripts/eva/coverage-gaps.mjs` finds complex functions that have an uncovered branch. It exports `detectCoverageGaps`, `parseLcov`, `measureComplexity` and `coverageGapsCollector`. It is a library and has no command. It runs no test and no coverage tool. You make the lcov file first.

1. Run the tests with the Node coverage reporter. Write the result to a file under `.apm/tmp/`:
   `node --experimental-strip-types --import ./test/setup.mjs --test --experimental-test-coverage --test-reporter=lcov --test-reporter-destination=.apm/tmp/coverage.lcov test/<file>`
2. Note the git SHA of the tree that you tested: `git rev-parse HEAD`.
3. Pass the file and the SHA to the collector: `coverageGapsCollector({ repository, revision, root, coverageFile, coverageRevision })`. Give `revision` and `coverageRevision` the same SHA. Run the collector with `runCollectors`.

If the two SHAs differ, or the file is missing, the detector reports the functions as `unknown` and proposes no gap. [Coverage gaps](../workflow/spec/report.md#coverage-gaps) gives the thresholds, the target roots, the exclusions and the evidence IDs. `test/eva-coverage-gaps.test.mjs` tests the module.

### Delivery quality

`scripts/eva/quality.mjs` measures the outcomes of a fixed cohort from one snapshot and a local evidence file. It exports `measureQuality`, `parseRegressionEvidence`, `compareToBaseline`, `readBaseline`, `writeBaseline` and `qualityCollector`. It is a library and has no command. It reads no GitHub data. You make the evidence file first. Each line is one `eva.regression` or `eva.revert` record. Write `coveredUntil` on a record to say that the file is complete up to that instant. Without it, every mature merge is `missing`, never clean.

`writeBaseline` stores the result in `.apm/eva/quality-baseline.json`. It keeps an existing baseline unless you pass `replace: true`. `compareToBaseline` compares only windows of the same length. To clean up, delete the file.

[Delivery quality](../workflow/spec/report.md#delivery-quality) gives the definitions, the evidence format and the exclusions. `test/eva-quality.test.mjs` tests the module.

### Review outcome samples

`scripts/eva/review-outcomes.mjs` turns the reviewer and verifier runs of a delivery snapshot into samples. It exports `extractReviewOutcomes`, `reviewOutcomesCollector` and `commitReviewOutcomes`. It is a library and has no command. It reads only the snapshot, so no finding text or path reaches a sample. Each sample keeps the issue, the revision, the role, the outcome class and the evidence IDs. It tells reviewer findings, verifier failures and missing reports apart, and counts runs that it cannot classify. [Review outcome samples](../workflow/spec/report.md#review-outcome-samples) gives the classes, the dedupe rule and the counts. `test/eva-review-outcomes.test.mjs` tests the module.

### ESLint suppression samples

`scripts/eva/eslint-suppressions.mjs` reads `eslint-suppressions.json` at a pinned git revision and checks each entry with the repository ESLint config in isolation. It exports `scanSuppressions` and `createCollector` for `runCollectors`. It emits `active-violation` and `obsolete-suppression` samples in the shared format and records failed checks by reason code. It is offline, writes no tracked files and has no new command. [ESLint suppression samples](../workflow/spec/report.md#eslint-suppression-samples) gives the input, classes, reason codes and isolation rules. `test/eva-eslint-suppressions.test.mjs` tests the module with isolated git fixtures.

### Intervention and recovery

`scripts/eva/intervention.mjs` measures human-decision load and automatic recovery from one delivery snapshot. It exports `measureIntervention`, `interventionCollector`, `DETECTOR_ID`, `DETECTOR_VERSION` and `DEFAULT_HORIZON_MS`. It is a library and has no command. It runs offline under `runCollectors` with a shared budget, imports no engine code and writes nothing outside the Eva store. [Intervention and recovery](../workflow/spec/report.md#intervention-and-recovery) defines admitted issues, distinct decisions, outcome buckets, observation horizon, recovery duration and recurrence. `test/eva-intervention.test.mjs` tests the module.

### CI recovery

`scripts/eva/ci-recovery.mjs` traces local CI failures through rework and recovery from an Eva snapshot. It exports `traceCiRecovery`, `ciRecoveryCollector`, `COLLECTOR_ID` and `CI_RECOVERY_VERSION`. It is a library and has no command. It makes no network call, imports no engine code and writes no file.

Pass a snapshot from `readSnapshot` to `traceCiRecovery(snapshot)`, or run `ciRecoveryCollector({ snapshot })` under `runCollectors`. The tracer separates `initial-failure`, `rerun`, `repair`, `subsequent-success` and `unresolved` chains, marks unclear matches as `ambiguous` with a reason ID, and counts `revise`, `review-fix`, `reviewer` and `verifier` runs separately. [CI recovery](../workflow/spec/report.md#ci-recovery) gives the classes, matching rules and limits. `test/eva-ci-recovery.test.mjs` tests the module.

### Failure ranking

`scripts/eva/failures.mjs` ranks recurring delivery failures from one Eva snapshot. It exports `rankFailures`, `failuresCollector`, `SUB_CAUSES`, `COLLECTOR_ID` and `FAILURES_VERSION`. It is a library and has no command. It runs offline, imports no engine code and makes no network call.

`rankFailures` reuses `measureQuality`, `measureIntervention`, `extractReviewOutcomes` and `traceCiRecovery` on the same snapshot. It ranks quality failures first, repeated human intervention second and delay third. It requires three distinct issues for a recurring candidate, marks unknown causes and overlapping waits, and compares available supervisor watch signals. [Failure ranking](../workflow/spec/report.md#failure-ranking) gives the candidate shape, ranking rules and budget limits. `test/eva-failures.test.mjs` tests the module.

`scripts/eva/proposals.mjs` selects local repair proposals from ranked failures and repository samples. It exports `selectProposals`, `proposalsCollector`, `proposalKey`, `evidenceFingerprint`, `groupEvidence`, `COLLECTOR_ID`, `PROPOSALS_VERSION`, `PROPOSALS_KIND`, `SLOT_LIMIT`, `TEMPLATES`, `SUB_TEMPLATES`, `TEMPLATE_TEXT` and `EXCLUSION_REASONS`. It is a library and has no command. It runs offline, publishes nothing, imports no engine code and writes no file.

`selectProposals` keys each candidate by repository, detector, class and target. It removes duplicates, open work and unchanged rejections. It simulates a two-slot `P3` budget with human work first. Each excluded candidate has a reason ID. A failure class with a qualifying sub-cause (`SUB_CAUSES` in `failures.mjs`) gives a `repair` proposal. A class with none gives a `diagnosis` task. `summary.md` shows each selected proposal as plain text from `TEMPLATE_TEXT`, with its affected issues. [Repair proposals](../workflow/spec/report.md#repair-proposals) gives the key, fingerprint, qualification, template and budget rules. `test/eva-proposals.test.mjs` tests the module.

### Testing Eva isolation

[Phase 2 and later](project-eva/README.md#experimental-scope) are planned experiments. The [permission keys](../workflow/spec/config.md#eva-experiment-permissions) have a gate, `experimentGrant`, and a storage path, `experimentDir`. Two experiment features use them. Both need the `replay` capability. `npm run eva:cases -- --repo <owner/repo>` stores replay cases. Its limits, cleanup and recovery steps are in [Replay case store](../workflow/spec/report.md#replay-case-store). `npm run eva:replay -- --repo <owner/repo>` replays the stored cases in disposable clones. It has finite limits for time, CPU, memory, disk and case runs, and it yields to live engine work. Use `--prune-only` to remove leftovers. Its limits, cleanup and recovery steps are in [Replay command](../workflow/spec/report.md#replay-command). `npm run eva:intake -- --repo <owner/repo>` needs the `issueIntake` and `replay` capabilities. It publishes eligible proposals with the simulated publisher by default, under finite limits, and it refuses when the supervisor mode is `idle`. The flag `--live` publishes real GitHub issues. It needs the `issueIntake` grant and the supervisor mode `autopilot`. Live publication is off by default, and the epic acceptance uses the simulated publisher. Its limits, cleanup and recovery steps are in [Intake command](../workflow/spec/report.md#intake-command).
Do not add them to existing installations. Test each implementation in disposable repositories.

The command for the isolation checks of this repository is:

```sh
node --experimental-strip-types --import ./test/setup.mjs --test test/eva-isolation.test.mjs
```

`npm test` and CI run the same file. The file uses temporary homes, a stub `gh` and a blocked `fetch`. It opens no port, no socket and no network connection. Its helpers are in `test/scans/scenario-helpers.mjs`, shared with `test/scans/portability-scenarios.test.mjs`. A `*.test.mjs` file registers its tests when another file imports it, so shared code does not go in a test file.

The checks cover the steps below as follows:
- Fresh install and upgrade give the prompts, policies, schedule and dispatch of the default config.
- A static import walk from `bin/apm-flow.mjs`, `bin/cli.mjs`, every `lib("cli/<name>")` command module that `bin/cli.mjs` loads, the engine tick and `server/engine-host.ts` reaches no experiment module. A module is an experiment module when a folder or file name of its path is `experiment` or `experiments`. A lazy `import()` is not a static edge.
- One engine tick, `scheduleStep` and `nonBlockingStep` add no experiment file, event, state file, GitHub call, model start, queue entry, decision or notification file.
- The Phase 1 counts, the offline report and Stats work with no grant.
- One grant for `replay` opens only `replay` for the exact repository. Another capability, another repository and a fork stay denied in `experimentGrant` and in `experimentDir`.
- A revoked grant denies on the next call, and a fresh `node` process also denies.
- A grant in `settings.yml` with `experiments` in a profile, the repository file or a runtime override gives the result of `settings.yml` alone.
- Each no-grant check has a control case that plants the activity and shows that the check sees it.
- `eva:cases`, `eva:replay` and `eva:intake` statically import only Node built-ins and the gate. With no grant, a grant for another repository or another capability, each command exits 1 with the gate reason. It reads no case, loads no experiment module, starts no process and makes no file. `--prune-only` gives the same result. `eva:intake` also needs the `replay` grant. `eva:intake --live` with no grant calls no `gh` runner, loads no module, reads no label and makes no file. The live tests use a fake `gh` runner (`test/eva-intake-gh-helper.mjs`) and make no network call. They show that a live write needs `--live`, the grant and the mode `autopilot` at each write point, and that a timeout during `create` makes no duplicate.

The limits, yield, cancellation and cleanup of `eva:replay` are in `test/eva-replay-command.test.mjs`. It uses a fake clock, fake timers, a fake meter input and fake children, and one test with real `git` and `node` children in a temporary folder.

An experiment feature must keep these rules, and its own tests must prove them:
- **Supported controls.** The grant in `settings.yml` is the only switch for a capability. Revoke it by editing the file. The gate reads the file again on each call. A stop of the engine also stops new work.
- **Resource limits.** Each experiment sets finite limits for time, CPU, memory, disk, concurrency and quota before it starts, and it stops at the first limit. The isolation test cannot use real CPU or memory limits, so each experiment test uses a fake clock and a fake resource meter. Experiments use no delivery slot.
- **Recovery rule.** After a revocation, a limit or a restart, stop new work and retries. Keep every pending recovery record. Never restart a trial. Reconcile pending effects under [supervisor authority](../workflow/spec/supervisor.md#eva-experiment-authority).
- **Safe cleanup.** Remove only paths that `experimentDir` gives, and only scratch files and expired cases. Keep ordinary history, other repositories' folders and unresolved recovery records. The folder key follows the state directory key (`owner/repo` becomes `owner-repo`), so two names that fold to the same key share a folder. Check the folder before you remove it.

1. Capture ordinary startup, an engine tick, Stats, a manual report and delivery of a user issue. Record imports, file activity, timers, calls and queue use.
2. Repeat with no grant, a conflicting profile and Autopilot. Assert no additional experiment activity. Compare prompts, checks and scheduling.
3. Enable only the capability under test for one repository. Use a fake publisher. Check that another repository on the same machine stays unchanged.
4. Run outside the engine tick. Set finite time, CPU, memory, disk, concurrency and quota limits. Exhaust each budget and introduce user work. Verify that experiments yield and use no delivery slots.
5. Revoke permission during a run and restart. Verify that workers stop and no publication repeats. Reconcile pending effects under [supervisor authority](../workflow/spec/supervisor.md#eva-experiment-authority).
6. Remove only owned scratch files and expired cases. Check that ordinary history and unresolved recovery records survive. Document the supported controls, limits and cleanup procedure with each implementation.
7. Run steps 1 and 2 as a CI job. The job must fail when an experiment module loads, or when a file, timer, call or queue entry appears with no grant.
8. Add bypass tests for the permission gate. Try each source that must not grant: global settings, a profile, a committed file, a runtime override, an agent, `init`, a migration and each supervisor mode, Autopilot too. Assert that each attempt is refused.
9. Put the command, result and head of each check in the PR body. The verifier fails the PR when this evidence is missing.

### Offline report

`npm run eva:report` runs the whole Phase 1 chain in one local command. It reads one snapshot of the engine state directory. It runs the five sample sources: ESLint suppressions, doc links, coverage gaps, review and verifier outcomes, and CI recovery. It then measures quality and intervention, ranks failures and selects local repair proposals. The command is offline. It makes no network call and no GitHub call. It never writes the engine state directory. It publishes nothing. It does not change supervisor authority or dispatch.

```sh
npm run eva:report -- --since 2026-12-01T00:00:00Z --until 2026-12-08T00:00:00Z --repo owner/name --lcov .apm/tmp/lcov.info
```

- `--since` and `--until` are required, as for `eva:snapshot`. The command never uses the current time. Each sample gets `--until` as its observation time, so the same window gives the same samples.
- `--repo <owner/name>` names the repository in the samples. The default is `local/repo`.
- `--root <dir>` is the git repository to scan. The default is the current directory. `--revision <ref>` is the commit to scan. The default is `HEAD`.
- `--state-dir <dir>` names the engine state directory. The default is the state directory of the current repository. The command only reads it.
- `--lcov <file>` is a coverage file that you made first. The command runs no test and no coverage tool. Without the file, coverage gaps are `unknown`.
- `--evidence <file>` is a regression evidence file for quality and failure ranking.
- `--open-work <file>` and `--decisions <file>` are local JSON arrays for repair proposals. Their shapes are in [Repair proposals](../workflow/spec/report.md#repair-proposals).
- `--store-dir <dir>` is the output directory. The default is `.apm/eva/`. The sample history is in its `history/` directory.
- `--max-bytes` (default 256 MiB), `--max-file-bytes` (default 8 MiB), `--max-records` (default 500,000), `--max-elapsed-ms` (default 300,000 ms), `--max-concurrency` (default 4) and `--max-output-bytes` (default 8 MiB) set the shared budget.

For a larger run, check the reason in `incomplete.json`. Increase `--max-records` for `budget:maxRecords`, `--max-bytes` for `budget:maxBytes` or `--max-elapsed-ms` for `budget:maxElapsedMs`. The byte or time limit can stop the run before it reaches 500,000 records.

A complete run writes `.apm/eva/report.json`, then `.apm/eva/summary.md`. Both files give the same counts, because the summary is made from the JSON. An incomplete run writes `.apm/eva/incomplete.json` with the reason. It keeps the last complete pair. The command exits with code 1 in that case. A run is incomplete after a cancel (Ctrl-C), an exhausted budget, a failed write or a failed history commit.

The command also measures the previous window of equal length, `[since - (until - since), since)`, with the same budget. It runs CI recovery, quality, intervention and failure ranking on that window. `report.json` gets the keys `windows`, `previous` and `comparison`. The summary shows one table for each measure with the previous value, the current value and the change. A change is `unknown` when a denominator is 0 or missing in either window. It is never 0 in that case. A previous window that is incomplete makes the whole run incomplete. The sample sources run on the current window only.

The merged deliveries are counted by origin: `human`, `generated`, `unknown` and `other`. The engine writes the origin, size and domain of each new `merged` event from the issue that the merge closes. `generated` means a bot author, the `apm:request` marker or a provider-id title prefix. `human` means a person as author and no such signal. Size is the `Size:*` label. Domain is the only `Area:*` label. A merge from before this change, a PR with no issue, or an issue with no such label stays `unknown`. The summary also shows the quality groups and the person-required groups by origin, size and domain, each with an `unknown` row. Harvested samples are counted apart, for each source. The summary shows this layout:

```text
# Eva offline report

- repository: owner/name
- window: 2026-12-01T00:00:00.000Z to 2026-12-08T00:00:00.000Z
- complete: true

## Merged deliveries by origin

| human | generated | unknown | other | total |
|---|---|---|---|---|
| 0 | 0 | 12 | 0 | 12 |

## Harvested samples

| Source | Samples | Retained in history |
|---|---|---|
| eslint-suppressions | 2 | 2 |
| doc-links | 1 | 1 |
| all | 3 | 3 |

## Comparison with the previous window

- previous window: 2026-11-24T00:00:00.000Z to 2026-12-01T00:00:00.000Z
- current window: 2026-12-01T00:00:00.000Z to 2026-12-08T00:00:00.000Z

### Quality

| Measure | Previous | Current | Change |
|---|---|---|---|
| cohort | 8 | 10 | +2 |
| firstPass | 0/0 (unknown) | 6/9 (0.667) | unknown |
```

The command keeps each sample in the history store. A rerun with the same window stores no sample twice. A run that stops during the history commit leaves the sources that it already committed. The next run gives the same `report.json` as a fresh run with an empty history.

To clean up, delete `.apm/eva/` for everything, or delete `.apm/eva/history/` for the samples only. Git ignores both. The next run builds them again from the inputs that are available. [Offline report](../workflow/spec/report.md#offline-report) gives the file formats and the commit order. `test/eva-compare.test.mjs` tests the comparison. The files `test/eva-report-*.test.mjs` test the command with fixtures in a temporary directory.

### Layout and CI

Repository layout:

- `shared/contracts.ts`: RPCs, plugin settings, and workflow schema.
- `server/`: `gh` calls and per-repository workflow resolution (`logic.ts` holds pure logic).
- `client/`: the Paseo board UI.
- `bin/` and `workflow/`: the CLI, library, specs, and templates.
- `skills/` and `agents/`: kit skills and agents.
- `docs/`: user guides, specs, reports, and brand assets (`docs/assets/`, `docs/assets/brand/`).

Who runs which local checks is defined in [AGENTS.md](../AGENTS.md). `test/setup.mjs` keeps tests sandbox-safe using a folder of its own for each run (`apm-test-*` in the system temporary folder, or `.apm/tmp/test-*` in the worktree when a sandbox refuses that folder; each test file process makes its folder and removes it when the process ends, and the [sweep](#test-slots) removes the folders of dead runs), an empty git config, isolated APM config/state homes, and `APM_IDENTITY=human`, so the git calls of test fixtures do not go through the identity wrappers of an agent session ([permissions.md](../workflow/spec/permissions.md) section 1a). `test/setup.mjs` also sets `NODE_COMPILE_CACHE`, so the processes that a test starts (mostly `node bin/apm-flow.mjs`) reuse compiled code between runs ([Test slots](#test-slots), Compile cache).

CI runs an `npm audit --omit=dev --audit-level=moderate` check of production dependencies (dev-only advisories are an accepted risk, see [CONTRIBUTING.md](../CONTRIBUTING.md#develop)), typecheck, tests, lint, and a Git-source board install check (`.github/scripts/plugin-git-install.sh`, installing into a throwaway Paseo daemon and asserting `apm` reaches `running`) on every PR and push to `main`. `apm-flow labels check` audits live issues and labels on `main` daily and on demand; its findings are warnings and do not fail PR CI. Every CI job has a `timeout-minutes` limit (`lint`, `test` and `git-install` 15, `issues` 10, `check` 5, and the `release` job in `release.yml` 20), so GitHub ends a hung job as timed out and the engine counts it as red CI. `npm test` passes `--test-timeout=120000`, so one stuck test fails with its name and does not hang the suite. CI splits this work over parallel jobs: the `lint` job runs the audit, typecheck, ESLint, the static scans of the whole repository (`test/scans/`, `npm run test:scans`) and the skills lint, and four `test` jobs each run one shard of the other test files (`--test-shard=<i>/4`, each file in one shard). A last `check` job passes only when the `lint` job and every shard passed. `npm test` on your computer runs all of them in one command.

### Run the CLI in a test

`bin/cli.mjs` exports `run({ argv, env, cwd, stdout, stderr })` (#1875). It runs one command in the same process and returns the exit code. One call reads only its own argv, env and cwd. It writes only to the streams it receives. It never ends the process. `bin/apm-flow.mjs` calls `run` with the `process` values and then calls `process.exit` with the result.

A handler ends a command in one of two ways. It returns a number, or it calls `cli.exit(code)`, which throws a `CliExit` (`workflow/lib/cli-exit.mjs`). A `catch` that can catch the signal rethrows it with `if (isCliExit(e)) throw e`. A usage error (`cli.fail`) gives exit code 2. Any other error writes its message to stderr and gives exit code 1. A handler and the library code that it calls on the CLI path do not read `process.env`, `process.cwd()` or `process.argv`, and do not set `process.exitCode`. They read `cli.env`, `cli.cwd` and `cli.bin`, and they return their exit code.

To call the CLI in a test, import `runCli` from `test/cli-run-helper.mjs`:

```js
const { code, stdout, stderr } = await runCli(["state"], { env, cwd });
```

`env` and `cwd` default to the values of the test process. Give a call its own `APM_CONFIG_HOME` and `XDG_STATE_HOME` to keep its files out of the folders of the test process. See `test/cli-run.test.mjs`.

Start the real CLI (`spawnSync` of `bin/apm-flow.mjs`) when the test must cover one of these:

- The kit-intact guard and the exit-75 load path, which are in `bin/apm-flow.mjs`.
- `readStdin`, which reads file descriptor 0.
- Process signals.
- A command that starts apm-flow again (`setup`, `schedule`) or a provider process (`permissions run`, `identity run`).

### Test slots

`apm-flow test` runs the repository's `commands.test` in the checkout root. First it takes a host-wide slot (`workflow/lib/test-slot.mjs`, #1780, #1846). The slot limits how many full runs go at one time on one host, so the test runs of several agents do not overload the CPU. An implementer runs `apm-flow test` for the full suite before each handover. `npm test` in this repository runs the tests directly and takes no slot.

- **Command.** `apm-flow test` takes no argument. It reads `commands.test` from the config at the recorded default-branch commit, also in a linked worktree. A branch thus cannot change or empty the command that `apm-flow test` runs. In a linked worktree, when no base commit is recorded or the recorded commit cannot be read, the config of the working tree would be the source. `apm-flow test` then refuses to run and says so, and it prints the config warnings to stderr. A plain command (one program with plain words) runs as argv, with no shell. Any other command (an operator, a variable, a glob) runs through `/bin/sh -c`. The command gets the environment of `apm-flow test`, and the exit code of `apm-flow test` is the exit code of the command. When a signal ends the command, `apm-flow test` dies of the same signal. When `commands.test` is empty on the default branch, `apm-flow test` prints `Full test: not configured (commands.test is empty), skipped with a warning` to stderr, takes no slot, runs nothing and exits 0. It needs an active profile, as the other commands that read the config do.
- **Count.** Set `engine.hostLoad.testSlots` in a local profile (policy scope) to a whole number of 0 or more. `0` turns the slot off. The default `null` gives one slot for each 6 cores (`CORES_PER_RUN`), and at least 1. A 12-core host gets 2 slots. One full run keeps about 3.6 cores busy on average, with peaks above that (459 s user and 324 s system CPU time in 217 s, from one run on a 12-core host that also ran other agents, for #1780; the host load during that run was not recorded, so the figure is an estimate). Two slots thus keep about 7 of 12 cores busy and leave cores for the engine, the agents and the other checks.
- **Wait.** When all slots are in use, the run waits. On a terminal, one line shows the time waited and updates in place. Without a terminal, the run prints one line when the wait starts and one line with the total wait when the tests start.
- **Release.** The run frees its slot when the tests end, also when they fail. On SIGINT, SIGTERM or SIGHUP, `apm-flow test` sends the signal to the process group of the tests (the command leads its own group, so a shell and the programs it started all get it), frees the slot and then stops with the same signal. A slot file names the `apm-flow test` process and the test process. The slot is free again when both processes are gone, so a crash or a SIGKILL loses no slot.
- **Folder.** The slots are files in `apm-test-slots-<uid>` in the host temporary folder. Every checkout, worktree and repository of the same user on the host shares that folder. Only that user can open it. When the folder cannot be made or written, the run prints one warning line and runs the tests without a slot. Some provider CLIs give each session its own temporary folder (`muse-<12 hex>` for muse) and set it as `TMPDIR`. In such a session, the host temporary folder is the parent of the session folder (`hostTmp` in `workflow/lib/session-tmp.mjs`, #2664). Thus the slots, and the compile cache below, are shared by all sessions. A sandbox that refuses the host temporary folder gets the slots in the temporary folder of the process, as before. The run folder of a test run also goes in the host temporary folder first, so the sweep of the next session finds it. `APM_TEST_SLOT_DIR` sets another folder (the tests of the slot use it). No other environment variable sets the slot: `APM_TEST_SLOTS` is not read any more.
- **Active-test marker (#1984).** `apm-flow test` writes `.apm/test-runs/test-<pid>.json` in the checkout before it waits for a slot, and removes it when the run ends. This happens also with `testSlots` 0 or `CI` set. The engine reads the marker to see that an implementer still waits for its own test run. Cause of the failed runs of #1958 and #1965: the implementer ended its turn and waited for a background test. The agent was idle with no active turn, so the engine ended the run, re-asked for a report after 30 seconds, and stalled the issue when the agent answered `failed`. Now the run stays `running` while the marker is live, and the engine never re-asks an agent that works again. Run `apm-flow test` in the foreground: wait for its exit code before the turn ends. A run that still ends with commits on no remote gets one automatic turn before a stall card opens. The spec is in [engine.md](../workflow/spec/engine.md), section "Implementer binding" and "Tick", step Collect.
- **Run folder.** `apm-flow test` makes no temporary folder of its own. Each test file process makes its folder in `test/setup.mjs` (#1855): one `apm-test-XXXXXX` folder in the system temporary folder, with the owner record `owner.json` (the process pid, the test pid and the start time). The process removes it when it ends, and on SIGINT, SIGTERM or SIGHUP. A caller that sets `APM_TEST_TMP` shares one folder between processes, and keeps it. Each process works in its own `pXXXXXX` folder inside it, made with `mkdtemp`, so files that run in parallel do not see each other's files.
- **Sweep.** Each test file process first removes the folders of dead runs, in the system temporary folder (`apm-test-XXXXXX`) and in `.apm/tmp` (`test-XXXXXX`). The sweep removes a folder only when all of these are true: the name has exactly that form (it does not match `apm-test-slots-<uid>`), the entry is a real folder of the same user, neither the owner pid nor the test pid is alive, and the start time is more than 60 seconds ago. A folder with no owner record comes from an older version of the code. The sweep removes it only when its modification time is more than 24 hours ago. A run killed with SIGKILL thus leaves its folder only until the next run. A direct run of one file (`node … --test test/<file>`) does the same. `APM_TEST_REPO_TMP` replaces the `.apm/tmp` base (the tests of the setup use it, so they never list the real folder of the checkout). In a provider session folder, the sweep lists the host temporary folder (the parent) as well, so it finds the dead run folders of earlier sessions. Folders in the system temporary folder with other names, from versions before the setup moved `TMPDIR`, stay. Remove them by hand once.
- **Session folders (#2664).** The session folder of an ended provider session stays on disk. `apm-flow cleanup --session-tmp` removes it. `--dry-run` lists each folder with its size and age, and the total size, and removes nothing. `--json` prints the same data. The patterns are in `SESSION_TMP_PATTERNS` (`muse-<12 hex>` only, with exactly 12 lower-case hex digits). A folder goes only when all of these are true: the entry is a real folder (not a link) of the same user, the newest modification time in its tree is more than 24 hours ago, it is not the temporary folder of the command itself, and no live process of the user uses it. A process uses a folder when one of its open files or its working folder is inside it (`lsof -u <uid> -Fn`), or when its environment names the folder (`ps -E`). The command matches the probe text on the folder name after a slash, not on the full path. A process can hold the path in a form without the `/private` prefix of macOS. The probe runs again just before each removal. When the probe fails, the command removes nothing, exits 1 and says why. `apm-flow doctor` warns with the `session-tmp` check about the folders that the command can remove. The engine does not remove them by itself. Add the pattern of another provider to `SESSION_TMP_PATTERNS` when you see its session folders.
- **Compile cache.** Node can keep compiled code between runs (#1866). The folder is `apm-test-compile-cache-<uid>` in the host temporary folder (outside a provider session folder; when that folder is refused, the temporary folder of the process). It has mode 0700. `test/setup.mjs` sets `NODE_COMPILE_CACHE` to this folder with `??=`, for the processes that a test file starts, and it turns the cache on for the modules that the test file process loads after the setup (`module.enableCompileCache`). `apm-flow test` does not set the variable, so the runner process itself starts without the cache. The setup reads the system temporary folder before it changes `TMPDIR`, so the folder is outside the repository and outside the run folder. A value that is already set stays. The cache is never test state: Node checks each entry against the source and the V8 flags, so an old entry gives only a miss. Node keys each entry by the absolute path of the source file, so each new checkout path adds a full set of entries (about 450 000 files a day on a busy host). The limit: after it chooses the folder, `test/setup.mjs` calls `pruneCompileCache` (`scripts/test-tmp.mjs`). It removes the entry files that are older than 24 hours (by mtime, because Node writes an entry once) and the version folders that become empty. It runs at most once in each hour for all test file processes together: a stamp file and an exclusive-create lock file in the folder decide which process prunes. It uses `lstat` only, never follows a link, and skips folders and files of another user. It ignores each error. It never prunes a `NODE_COMPILE_CACHE` that the caller set. A second run within a day in the same checkout still hits the cache. A checkout with no run for more than a day gets one cold run. A test that needs a cold start sets its own `NODE_COMPILE_CACHE`. When the folder cannot be made, is a link, or belongs to another user, no cache is set and the run goes on without it. The sweep never removes the folder, because its name does not match `apm-test-XXXXXX`. Delete it by hand to start cold.
- **Container runner.** The repository key `testContainer` (an empty mapping is valid) makes `apm-flow test` run `commands.test` in a Linux container (`workflow/lib/test-container.mjs`). This repository sets `testContainer: {}` based on the [host vs container test runner report](reports/host-vs-container-test-runner.md) ([#2270](https://github.com/Frees0u1/apm/issues/2270), [#2323](https://github.com/Frees0u1/apm/issues/2323)). Without the key, the command runs on the host. The removed machine key `engine.hostLoad.testRunner` has no effect and gives a config warning. The slot, the active-test marker, the exit code and the signal behavior do not change.
  - **Copy.** The container mounts the checkout read-only at `/src`. It copies the checkout to a folder inside the container, without `node_modules` and `.apm`. In a linked worktree the host resolves `HEAD`. The container mounts only the `objects` folder of the git common dir, read-only, and makes the copy a git repository of its own with that folder as alternate object store, so git works there. No git command in the container reads the host git config, hooks or worktree git dir. If this git step fails, the container prints one `test-slot:` line to stderr. The line names the step and the prerequisite: the container runtime shares the `objects` path, and user `1000` can read it. If the host cannot resolve `HEAD`, the run falls back to the host with one warning. It runs the first available setup command (`testContainer.setup`, `commands.setup` or `npm ci` for a root package only) and then `commands.test`, as the user `1000:1000`. A named volume `apm-test-cache` keeps the npm cache between runs.
  - **Outputs.** After the run, the kit copies only the `testContainer.outputs` paths back with `docker cp` and removes the container. The run writes nothing to the checkout through a mount.
  - **Image.** `testContainer.image` names an image. `testContainer.dockerfile` is built with no build context. It must be a regular file inside the checkout: a link or a device is refused, and the run goes on the host with a warning. `testContainer.image` must be an image reference with no leading `-` and no whitespace. With neither and a root `package.json`, the kit builds `node:<major>` with `git` and `python3`. The tag is a hash of the Dockerfile text. The build gets no `--build-arg` and no host environment. Other roots need an explicit image or Dockerfile. Otherwise doctor warns and the runner uses the host with a warning.
  - **Build permissions.** If Docker uses Buildx to build the image, Buildx must be able to write its activity record on the host. If the build fails, check the warning for the path that Docker could not write. The kit then runs the tests on the host.
  - **Environment.** The container gets only `CI`, `FORCE_COLOR` and `NO_COLOR` from the environment of `apm-flow test`, and only when `neverFollow` (`workflow/lib/broker-vars.mjs`) does not match the name. No token and no loader variable reaches the container.
  - **Signals.** On SIGINT, SIGTERM or SIGHUP, `apm-flow test` stops the container by name (`docker stop`), frees the slot and dies of the signal. A container `apm-test-<pid>` whose `apm-flow test` process is dead is removed before the next container run starts. The slot records the pid of the `docker run` client and the container name. A SIGKILL of `apm-flow test` alone keeps the slot taken while the container runs. When a tree kill ends both the wrapper and the client, the container goes on. The next run that frees that slot also removes the container (`docker rm -f`), so the slot count holds. Until then the active-test marker is already gone, so the engine does not see that test run.
  - **Fallback.** With no runtime that answers (`docker version` has a 5 second limit), a failed image build, or a container that does not start (`docker run` exit code 125 and `docker inspect` shows that the container never ran; a test command that exits with 125 is the result of the run), `apm-flow test` prints one `test-slot:` line that names the reason and runs the command on the host.
  - **Tests.** Every test of this path injects a fake runtime. No test starts a container.
  - **Best practices.** On macOS multi-agent hosts, cap the container VM at about two-thirds of host CPU cores (for example, 8 of 12 cores). In the [#2270](https://github.com/Frees0u1/apm/issues/2270) comparison, an 8-core VM cap kept `load5` under the host core count (max 11.63), eliminated active `fseventsd` probe timeouts, and cut median full-test wall time from 306 s to 81 s with `engine.hostLoad.testSlots` at the default (`null`, 1 slot per 6 cores). Non-Node repositories should set `testContainer.image` or `testContainer.dockerfile` and `testContainer.setup` (with user `1000:1000` able to write `/apm-cache` and run `git`, `tar`, and `sh`). After switching a busy host from host tests to container tests, restart `fseventsd` once (`sudo killall fseventsd`) and check health with `apm-flow doctor`.
- **Run log and host load experiment (#2322).** Use this procedure to compare the host runner with the container runner ([#2270](https://github.com/Frees0u1/apm/issues/2270)).
  - **Run log.** Each full run of `apm-flow test` adds one JSON line to `test-runs.jsonl` in the state directory of the primary checkout. The line holds `startedAt` (epoch ms, when the run holds its slot), `wallMs`, `runner` (`host` or `container`), `fallback` (the reason, only when a container run went to the host), `head` (the checkout `HEAD`, or null), `code` and `signal`. An empty `commands.test` writes no line. When the write fails, `apm-flow test` prints one `warning:` line. The exit code, the signal and the slot do not change. The engine removes entries older than `state.keepDays` UTC days. Appends and cleanup share `test-runs.lock`.
  - **Samples.** `npm run host-load-experiment -- sample` adds one line to `host-load-samples.jsonl` in the same folder: the time, the fseventsd memory (`rssMB`) and CPU time (`cpuSeconds`) from `ps`, `probeMs`, `load5`, `cores`, `capacity` (`dispatch.capacity`), `testSlots` and `testRunner`. `testRunner` is the runner that `apm-flow test` selects from the config: `container` with `testContainer`, else `host`. `probeMs` is the time until a watcher sees the events of 3 files that the script writes in a new temporary folder. It is `null` after a timeout of 10 seconds. Each sample reads the config at the time of the sample, so a runner switch in the procedure needs no restart of the sampler. If the config cannot be read for one sample, that line holds the last good values and the field `note` with the fixed text `config unreadable; last good values`. The sampler continues. `--every <minutes>` repeats the sample until SIGINT or SIGTERM. The default is 5 minutes when `--every` has no value. Start it in a terminal that stays open for the whole experiment.
  - **Procedure.** Do these steps for each window:
    1. Restart fseventsd (`sudo killall fseventsd`), so each window starts with the same daemon state.
    2. Keep `dispatch.capacity` and `engine.hostLoad.testSlots` the same in both windows.
    3. Run the window for at least 24 hours with the sampler on.
    4. At the end of the first window, switch the runner. Merge a PR that adds or removes `testContainer` in the repository config. Write down the time of the switch. Restart fseventsd again, then run the second window.
  - **Report.** `npm run host-load-experiment -- report --switch <time> [--from <time>] [--to <time>]` prints the same figures for the window before and the window after the switch. The times are ISO times with an offset, such as `2026-12-28T10:00:00+08:00`. The figures: fseventsd memory (first, last, maximum and growth), fseventsd CPU (first, last and growth), the probe delay (p50, p95, maximum and timeouts), the number of full runs with the wall time p50 and p95, the load average, the number of handovers (implementer runs with the status `awaiting-approval`), the issues whose runs cross the switch, and the result of each full run against the CI conclusion for the same head. The CPU growth of a window is the sum of the positive steps between successive readings. A reading that is lower than the one before it means that fseventsd restarted. It adds zero, and the report names the number of restarts in that window. Each window is checked on its own: a drop across the switch is no restart. The CI conclusions come from one `gh run list --json headSha,status,conclusion --limit 1000` call, which the report makes when it first needs a head. The report groups the runs by full head SHA and uses the latest 20 runs of each head. A head that is not in the list gets one `gh run list --commit <sha>` call. If the batch call fails, every head gets that call. A head with a run in progress has an unknown CI conclusion and no extra call. A run list that is cut at 1000 runs can miss an older run of a head. The report marks a window where `capacity` or `testSlots` changed. It prints only counts, issue numbers, short SHAs, times and figures. The two logs have no size limit.
- **No slot.** `npm test`, a test of one file (`node … --test test/<file>`), `npm run test:scans` and CI take no slot. CI runs `npm test` directly, and `apm-flow test` takes no slot when `CI` is set (and is not `false`). A maintainer who runs `npm test` by hand takes no slot either.

## Measuring Claude implementer context costs

Run this local experiment from the repository root. It reads existing Claude Code transcripts and engine run records. It never starts a job, switches a profile, or sends logs elsewhere. Leave transcript retention enabled until the report is generated.

### Prepare once

Choose a completed baseline window and a non-overlapping observation start using timestamps with explicit UTC offsets.

```sh
node scripts/context-experiment.mjs init PROFILE FROM TO SINCE
```

This freezes an exclusive local snapshot at `.apm/context-experiment/baseline.json` (a second `init` refuses to overwrite it). For additional studies, pass `--name <study>` to both commands so each study uses `.apm/context-experiment/studies/<study>/`:

```sh
node scripts/context-experiment.mjs init PROFILE FROM TO SINCE --name stable-prefix
node scripts/context-experiment.mjs report --name stable-prefix
```

Choose one intervention per study. The tool matches the same profile, provider, and effort and prices Sonnet 5.5 parent requests only. Runs from other providers are counted per provider without cost because their logs lack comparable cache accounting. Cross-model comparisons require separate pricing and matching rules.

### Observe

Keep the same account, profile, model, and effort where possible, using routine work without duplicate dispatch. Do not change prompts or compress sessions during observation; record unavoidable changes separately.

```sh
node scripts/context-experiment.mjs report
```

Run this on demand after normal turns finish; no watcher is needed. Results are written locally to `.apm/context-experiment/comparison.json`. Missing and incomplete turns are flagged; a zero matched count means no comparison is available yet.

Compare first-request cache writes alongside reads, cost per turn, verifier outcomes, and follow-up counts. Inspect excluded rows and small samples before drawing conclusions: the model can do different amounts of work in the same phase, an hour between messages is only a grouping heuristic, and observational comparisons cannot establish causation.

See [workflow/spec/context-experiment.md](../workflow/spec/context-experiment.md).

### Measuring the handover preflight

The 2x2 handover preflight and stable-prefix layout study concluded on 2026-12-22 (#1373): `handoverPreflight` passed the adoption criterion (`z = -2.59`) and is now rolled out to 100% of eligible implementer turns by default (`handoverPreflight: true`), while `promptLayoutExperiment` is retired as a no-op (original layout retained). See [the experiment report](reports/context-experiment-handover-and-layout.md). The key `skillPreflight` (default on since #1799, needs `handoverPreflight: true`) adds the skill pre-check (`apm-flow skills check <pr>`) to the preflight. With `selfReview.enabled: true`, the preflight also checks that the selected skill ran on the Self-review range, and that the entry records the `git show --remerge-diff` result of each merge commit in that range.

To inspect historical study runs from local engine logs and Claude transcripts:

```sh
node scripts/context-experiment.mjs handover
node scripts/context-experiment.mjs handover --since YYYY-MM-DD --json
```

The report shows pending issues immediately. Each issue enters the comparison after 48 hours of follow-up. Compare turns that address handover-related verifier failures for the preflight. For the layout, compare cache writes and reads on the first request of each issue's initial implementer turn. The report shows follow-up cache use separately. Each cache figure shows the mean and the median. A band table splits initial and follow-up cache writes and reads by the gap before the turn (under 1 hour, at least 1 hour, unknown) with a turn count for each arm and band. A second table, "Concurrent session band", splits the same figures by the time since another session (another transcript of the sample) last sent a request: under 5 minutes, 5 minutes to under 1 hour, at least 1 hour, or none. Use it to see whether a cache-read difference comes from concurrent sessions. It is a stratum only and does not predict a cache hit. Compare arms inside one band: a few cold-start turns (at least 1 hour) can dominate an overall mean. The initial first request is mostly the provider's own prompt, so it may not separate the arms. `--json` returns the same figures. It also gives merge rate, verifier first-pass rate, time to merge and API-equivalent implementer cost per merged PR. Use the four combinations to see each effect with the other factor held fixed, and check their interaction. Check sample counts and cost coverage before interpreting differences. Each arm also lists the engine commits and prompt hashes its implementer runs used (`experimentVersion` on the run record; older runs show `unknown`). A `WARNING` line means the preflight text or a layout changed during the study, so the arms may not compare cleanly. The report uses existing logs and can run while normal work continues.

The experiment has a target: 22 mature issues in each of the four cells. The report prints `<cell>: <mature>/<target> mature` for each cell and says whether every cell reached it. Looks before that are descriptive only: do not stop or adopt a factor. At the target, the maintainer continues to a larger target, stops with a null result, or stops with an adoption decision. The flags, versions, salts, prompts, the handover classifier and the 48-hour follow-up window stay fixed until the target is reached. The spec also gives the adoption criterion (a z test on the preflight effect). See [Sample size and stopping](../workflow/spec/context-experiment.md#sample-size-and-stopping).

### Measuring the handover rules

The handover rules study (#2795, key `handoverRulesExperiment`) has its own report:

```sh
node scripts/context-experiment.mjs rules
node scripts/context-experiment.mjs rules --since YYYY-MM-DD --json
```

Use `--since` with the time of the deploy. The command reads local files and one read-only `git log`. It makes no network call and no write. It prints, for each arm: the counts of enrolled, mature, pending, mixed and merged issues, verifier fails for each mature issue with the sample SD, the first verifier pass rate, and the fail causes (`failed-before`, `self-review`, `final-head`, `unmet-ac`, `docs-drift`, `deviations`, `corrections`, `other`). It then prints the target status (83 mature issues in each arm), an early-adoption line, the H1 `z` value and each guardrail with its numerator and denominator. A `breaches` line names each guardrail that holds. False block prints as `manual`: check it by hand. A `WARNING` line means the treatment arm saw more than one rules hash. The early-adoption line shows the days of the study (of 3), the mature issues in each arm (of 30) and the `z` value (it must be below −3, confidence 99.7%). It ends with `conditions met` or `not met`. It does not check the guardrails: look at each breach by hand, because one event in an arm is not a real breach. No action happens on its own: the maintainer records the decision on #2801. The rule is in [Early adoption](../workflow/spec/context-experiment.md#handover-rules-experiment). `--json` returns the same figures, and the `early` field holds the early-adoption status (`ready` is true when the three computed conditions hold). With the key off, the report is empty and does not fail. The definitions and sources are in [Handover rules experiment](../workflow/spec/context-experiment.md#handover-rules-experiment).

## Release

**Local prereleases**: CI publishes no GitHub prerelease. A merge to `main` creates no tag and no release. Make a prerelease build on your computer:

- Run `node scripts/pack-main.mjs` (optional `--out <dir>`, default `<tmpdir>/apm-pack`). The script prints the path of the npm archive. The version is `<base>-<count>.<short hash>`, for example `0.7.1-31.68ec121`. At a tagged release commit, the version is the plain release version.
- Install the CLI from the archive: `npm install -g <archive>`.
- Install the board from Git: `paseo plugin install git:<owner>/apm --ref <commit>`.
- See [workflow/spec/merge.md](../workflow/spec/merge.md#6-local-prereleases).

**Formal releases**: See [CONTRIBUTING.md](../CONTRIBUTING.md#release) for version selection, owner approval (`/release-minor X.Y.0`), `CHANGELOG.md` updates, and the Release workflow. A major bump requires updating [workflow/spec/merge.md#5-formal-releases](../workflow/spec/merge.md#5-formal-releases). Never tag by hand. After the Release workflow tags the release, follow the [Formal Release Deployment checklist](../.github/apm/post-merge.md#2-formal-release-deployment-npm-package).

**Documentation**: Update the relevant `docs/` and `workflow/spec/` pages in any PR that changes user-visible behavior. Update `CHANGELOG.md` and review both READMEs only for an explicitly requested formal release (see [AGENTS.md](../AGENTS.md)).

See also [CONTRIBUTING.md](../CONTRIBUTING.md), [SECURITY.md](../SECURITY.md), [CHANGELOG.md](../CHANGELOG.md), and the design record [docs/workflow-kit-plan.md](workflow-kit-plan.md).
