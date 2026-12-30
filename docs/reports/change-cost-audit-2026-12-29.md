# Cost of safe changes

## Conclusions

Start with the request indicator. One priority decision controls both the visible text and the screen reader label. A change to only one can give two different answers for the same queue.

Protect the state writer with one collision test. A failed write must preserve a file that another writer owns. The existing rename test covers a different case.

The engine tick leads churn. The panel and contracts files rank in both lists. Check both sides of a change to a run field before you change the board.

## 1. Size and churn

I counted lines with `wc -l` on the tracked paths from `git ls-files workflow/lib server client shared` at 68a5a797. I counted paths in `git log --since=30.days --name-only --format= -- workflow/lib server client shared` on 2026-12-30. Each occurrence counts once. The last column gives line numbers in the named file.

| Rank | File | Lines | Changes | Jobs |
| --- | --- | ---: | ---: | --- |
| Size 1 | `shared/contracts.ts` | 999 | 121 | 44 moves, 116 config upgrades, 475 counts |
| Size 2 | `client/i18n/catalogs/en.ts` | 998 | 18 | 10 client messages, 994 key types, 996 catalog merge |
| Size 3 | `shared/panel.ts` | 991 | 122 | 72 run rows, 103 decisions, 206 provider tiles |
| Size 4 | `workflow/lib/doctor.mjs` | 988 | 80 | 62 memory limits, 110 writing skills, 727 identity |
| Size 5 | `workflow/lib/engine/supervisor-agent.mjs` | 984 | 35 | 84 availability, 150 provider choice, 212 briefs |
| Size 6 | `server/apm.ts` | 983 | 85 | 105 CLI calls, 117 inbox counts, 142 feed payloads |
| Size 7 | `client/NeedsYou.tsx` | 972 | 53 | 119 questions, 271 intake, 339 permissions |
| Size 8 | `workflow/lib/engine/backends/paseo.mjs` | 964 | 57 | 58 connection, 117 final turns, 257 usage |
| Size 9 | `client/Requests.tsx` | 962 | 35 | 77 request state, 340 compose, 696 indicator |
| Size 10 | `shared/line-history.mjs` | 962 | 17 | 38 timelines, 80 run folding, 176 holds |
| Churn 1 | `workflow/lib/engine/tick.mjs` | 888 | 149 | 112 confinement, 168 admission, 323 broker pass |
| Churn 2 | `shared/panel.ts` | 991 | 122 | 72 run rows, 103 decisions, 206 provider tiles |
| Churn 3 | `shared/contracts.ts` | 999 | 121 | 44 moves, 116 config upgrades, 475 counts |
| Churn 4 | `client/Screen.tsx` | 348 | 113 | 47 screen routing, 308 toolbar |
| Churn 5 | `workflow/lib/engine/panel.mjs` | 842 | 90 | 112 runtime entries, 159 providers, 203 permissions |
| Churn 6 | `workflow/lib/broker.mjs` | 534 | 89 | 52 request actions, 79 directory changes, 164 redirects |
| Churn 7 | `client/Apm.tsx` | 178 | 88 | 43 subscriptions, 103 snapshots, 128 APM view |
| Churn 8 | `shared/config-schema.mjs` | 919 | 87 | 19 providers, 97 key migration, 384 validation |
| Churn 9 | `server/apm.ts` | 983 | 85 | 105 CLI calls, 117 inbox counts, 142 feed payloads |
| Churn 10 | `workflow/lib/help.mjs` | 492 | 83 | 7 help text, 482 command usage |

A change to admission in the tick can affect which runs get a broker pass. A new run field can require a schema change in the panel and a change to the feed in the server. For a new message, check the key type and the merged catalog together. These ranks measure exposure. They do not measure defects.

## 2. Near-copies

- `client/Requests.tsx:702,705` selects failed, review, filing, drafting or idle twice. With one failed and one preview request, both labels must select failure. #1642 covered the toast and row, not this indicator.
- `shared/tab-opens.mjs:26,35` formats the same UTC day twice. The board writes the name at `server/tab-opens.ts:50`. The engine uses the other formatter at `workflow/lib/engine/state/files.mjs:581`. A suffix change on one side can omit the first day. Use one formatter when the format changes. #2257 covers storage and reporting.

The writer and mutex pairs already share implementations. The workflow files re-export the server functions at `workflow/lib/atomic-write.mjs:2` and `workflow/lib/mutex.mjs:2` (#1627 and #1477). The board calls the epic CLI at `server/epic-park.ts:27`. The CLI changes the label at `workflow/lib/epic-park.mjs:73`. A maintainer can change the label in one place.

## 3. Dead code

`npm run unused-exports` reported 318 candidates. #1473 covers the scan. I checked names with `rg -n -w -e 'name1|name2|…'` using all 318 names. A missing importer alone cannot prove that a function is dead.

- `useEngineWaits` has one hit at `client/RepoEngines.tsx:38`. No caller uses its fallback count. A change there cannot correct a stale chip. Check the live feed from #2156 instead.
- `rg -n -w PrPreview` found no importer in the repository. The only code hit is the type at `shared/contracts.ts:669`. Removing this alias leaves the schema export at line 668 intact.
- `REASONS` has one hit at `scripts/eva/eslint-suppressions.mjs:23`. Check the collector contract from #1216 before removing it. I found no direct caller for these names. I make no claim about external callers or computed property access.

The private lexer defaults `lits` to an empty array at `workflow/lib/parse-cmd.mjs:78`. Its only call at line 363 always supplies `cut.lits` from line 355. A change to the default cannot change heredoc parsing. Keep the explicit argument.

In `client/Requests.tsx:706–724` the compact failure pill returns first. The failure choices in the icon name, icon color and two badge colors cannot run. Changing these colors leaves the failure pill unchanged.

## 4. Risk and tests

I checked the test sources. These are specific gaps in the cases I found. I did not run a coverage or mutation test.

- State. `workflow/lib/state.mjs:48` calls the atomic writer. `server/atomic-write.mjs:14–18` distinguishes an exclusive create failure from a rename failure. `test/workflow-atomic-write.test.mjs:28–38,47–63` tests rename EEXIST and a partial write. It lacks a case for EEXIST before creation. Removing the guard could delete another writer's file. #1627 covers rename failure.
- Merge. `workflow/lib/engine/merge.mjs:132,152` rejects forks and waits for a new verifier after an answer. `test/workflow-engine-merge.test.mjs:123,1887–1888` checks both. A fork must stay out of the queue. A settled question must not count as a pass.
- Permissions. `workflow/lib/permissions.mjs:48` reads settings. `workflow/lib/policy.mjs:97` checks for a missing home. `test/policy-pure.test.mjs:10–20` checks both cases for home resolution. A missing home must not cause a crash. `workflow/lib/rules.mjs:42` makes an exception for worktrees. The broker test at `test/workflow-broker.test.mjs:1335` checks access to a worktree and denial of access to the surrounding state (#298). A broader denial could block edits in the worktree.
- Parser. `workflow/lib/parse-cmd.mjs:424` recognizes three Git flags. `test/workflow-broker.test.mjs:730` exercises the long pager flag. `rg -n 'no-optional-locks|stripGitGlobals' test` returned no hits. A change to the flag list could alter classification at `workflow/lib/broker.mjs:183`. This is a gap in explicit examples. I did not establish a different final decision. `test/workflow-shared-helpers.test.mjs:16–46` checks quote boundaries. `test/workflow-protocol.test.mjs` covers the report protocol.

## 5. ESLint suppressions

I summed each rule's count in `eslint-suppressions.json`. The 216 files have 808 suppressions.

| Rule | Count |
| --- | ---: |
| no-nested-ternary | 432 |
| complexity | 299 |
| max-depth | 51 |
| max-params | 26 |

The file entries give 15 nested ternaries and 3 complexity suppressions in `client/Requests.tsx`. The two label chains at lines 702 and 705 account for six nested expressions. The two icon choices at line 720 each add one. One status selection and the early return remove these eight sites. Check the count with ESLint during the change.

Other large groups include `client/LiveUpdates.tsx` (12 nested ternaries, 1 complexity) and `shared/panel.ts` (10 and 3). #1636 and #1640 cover the panel lookup work. I did not estimate savings for the other groups.

## Issue checks

I used `gh issue list --state all --search` with the ranked file names and these terms in separate searches.

- `atomic-write OR mutex OR suppressions OR unused OR parse-cmd OR state OR merge OR permissions OR epic-park OR tab-stats`
- `useEngineWaits OR RepoEngines OR quoteEnd OR tab-opens OR tab-stats OR nested-ternary`
- `"RequestsIndicator" OR "compact" "failed" "requests" OR "dayFile" OR "firstDayFile"`
- `"request indicator" OR "dead code" OR "unused exports" OR "tab open" "filename"`
- `"atomicWrite" OR "EEXIST" OR "stripGitGlobals" OR "no-optional-locks"`

I checked the scopes of #1473, #1627, #1636 and #1642. #1129 covers the broker split and #1128 covers the APM view split. The sibling audits #2441, #2442 and #2443 have separate scopes. This report uses the code and test cases above.

## Follow-up slices

1. **Select request indicator status once** (#2523, P2, S). Edit `client/Requests.tsx` and `eslint-suppressions.json`. Check mixed counts on compact and wide screens.
2. **Test atomic write collisions before rename** (#2522, P2, S). Edit `test/workflow-atomic-write.test.mjs`. Check both files and the original error.

Both requests returned Triage.
