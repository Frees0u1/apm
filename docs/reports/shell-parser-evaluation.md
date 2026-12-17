# Shell parser evaluation for the permission broker (#920)

## Conclusions

1. **Recommendation: keep the current parser.** Do not add a dependency now.
2. **A parser does not fix the problem in the issue.** 26 lines of the fixed set still ask. A rule stops 14 of them, and a rule and the parser together stop 11 more. The parser alone stops 1. Two or three more may depend only on variables that the loop unroller could resolve (see [Causes](#causes-of-the-26-lines-that-still-ask)). A perfect parser would settle 1 to 4 lines of 26.
3. **The candidates parse well.** `unbash` and `sh-syntax` parse all 38 lines of the set. Both give the same program list for every line, once command substitutions are walked (see [Findings on the candidates](#findings-on-the-candidates)). `bash-parser` fails on 7 lines.
4. **The candidates are not safer than the current parser by themselves.** They parse more than the current parser does, for example an unterminated here-document, a function definition and `<(...)`. An adapter must turn every such node into `ask`. The current parser refuses these forms already.
5. **If you want a parser later, pick `unbash` behind a flag.** It has no dependency, is about 375 kB, and is synchronous. `sh-syntax` is the most complete, but it adds 4.4 MB with a WASM file. Do that only after the rule gaps are closed and the parser still blocks real lines.
6. **Decision for the maintainer:** go or no-go on a parser issue. This report recommends **no-go for now**. The follow-up issues (#952, #953) address the actual causes.

## The fixed command set

- **Source.** The permission events of the engine log from 2026-12-17T09:00:00Z to 2026-12-17T15:30:34Z (the time of the supervisor comment on #920). `replayRequests` in `workflow/lib/explain.mjs` rebuilds each request.
- **Counts.** 712 checks since 09:00Z. 494 up to 15:30:34Z. 40 of them waited for the maintainer. 2 were repeats of a command already in the set and were removed. **38 lines remain**, of which 1 is an MCP request (`mcp ...`) and 37 are shell lines. The planner of #920 counted 45 waiting requests with no end time. The window here has an end time, so the numbers differ.
- **Today's decision on the 38 lines** (`apm-flow permissions explain`): 11 are allowed (5 by `read-search`, 4 by grants, 2 by `read-search` and local-command rules). 27 ask: 26 shell lines and the MCP request. The MCP request is out of scope for a shell parser.
- **Roles.** 37 lines belong to the implementer or the supervisor. 1 belongs to the planner (the MCP request).
- **Deny cases.** 27 literal commands copied from `test/workflow-broker.test.mjs` and `test/workflow-broker-vars.test.mjs`. 25 must be denied. 2 must not be denied (a quoted `gh pr merge` in an `echo` and in a commit message). They are in the table in [Deny cases](#deny-cases).
- **Privacy.** The report quotes no line from the set in full. Home paths, worktree names and issue text were removed. Lines are described by their form.
- **Safety.** No line was run. All lines were parsed as text, or judged by `explain`, which does not run a command.
- **Method files.** The measurement scripts stay in `.apm/tmp/` (not committed). They are about 300 lines of Node that call `explain`, `parseCommand` and the three packages.

## Candidates against the five criteria

| Criterion | `unbash` 6.0.6 | `sh-syntax` 0.8.7 | `bash-parser` 0.5.0 | current parser |
|---|---|---|---|---|
| Reputation | 158 stars (GitHub), created 2026-02-27, a single maintainer. Young. Its tests compare it with `bash-parser`, `sh-syntax` and `tree-sitter-bash`. | 74 stars, created 2022-04. Wraps `mvdan/sh`, a widely used Go parser. | 230 stars, created 2016. Last npm release 2022-06. | Own code, about 725 lines (`parse-cmd.mjs` 348, `shell-loop.mjs` 377). Tested by the deny tests. |
| Maintenance | Last push 2026-12-16. 3 open issues. 1 maintainer. | Last push 2026-12-17. 8 open issues. 1 maintainer on npm. | No release since 2022. 24 open issues. | The repository. |
| Fit | ESM, no build step, 0 dependencies, 375 kB unpacked, `engines.node >=14`. Pure JavaScript. Synchronous. | ESM. 0 dependencies. 4.4 MB with `main.wasm`. `parse` is async. A synchronous entry (`sh-syntax/sync`) exists and worked after `init()`. Needs WASM, no network. | 21 direct dependencies. 31 packages in total. Old Babel 6 line. | Fits. |
| Correctness on our input | 38 of 38 parse. 37 fully classifiable. | 38 of 38 parse. 37 fully classifiable. | 31 of 38 parse. 30 fully classifiable. | 26 of 38 parse. |
| Fail closed | Reports errors in an `errors` list (does not throw). The adapter must check it. Unknown nodes need an allowlist. | Throws `ParseError`. Unknown nodes need an allowlist. | Throws `SyntaxError` or `Error`. | Returns `null` (the broker asks). |

Sources: `npm view <package> time.modified version license dist.unpackedSize dependencies`, and `gh api repos/webpro-nl/unbash`, `gh api repos/un-ts/sh-syntax`, `gh api repos/vorpaljs/bash-parser` (stars, open issues, last push, read on 2026-12-17). I did not audit the security history of the packages.

**Fully classifiable** means: the line parses without error, no node is outside an allowlist of known node types, and every command has a literal program name. A line that parses is not a safe line.

**Counts.** The current-parser count (26 parse) is the number of lines where `parseCommand` returns a tree. It does not count lines that the loop unroller (`expandLoop`) or the broker handle through other layers. 11 of the 38 lines are allowed today.

## Findings on the candidates

- **Lazy nodes in `unbash`.** `unbash` builds the script of a command substitution on first access, behind a getter on the prototype. A walker that uses `Object.keys` does not see `$(...)`. My first run missed commands inside `$(...)` on 9 lines because of this. After the walker read `script`, `value` and `parts` by name, `unbash` and `sh-syntax` gave the same program list on all 38 lines. An adapter must use the exported `forEachChild` or read those properties. This is a way to fail open if it is done wrong.
- **Assignment-only commands.** `unbash` returns a command without a name for `X=1`. `sh-syntax` returns no call for it. The adapter must treat them as assignments.
- **`case`.** 1 line has a `case` statement. All three packages parse it. It is outside the allowlist, so it asks. The current parser does not read `case` either.
- **`bash-parser` failures.** 7 lines threw an error: heredocs with `${...}`, nested command substitutions in arguments, and a quoted `$(jq ...)` argument. It is not a candidate for adoption.
- **Differences from a real shell.** I found no case where `unbash` and `sh-syntax` disagree on a program name. I did not run any of the 38 lines in a shell to compare. The zsh-only differences that the broker handles (`zshSuffix` in `workflow/lib/broker.mjs`) are not seen by these parsers: they parse bash.

## Unknown and invalid syntax

Each cell is what the parser returns. `null (ask)` means the broker asks today.

| Input | current | `unbash` | `sh-syntax` | `bash-parser` |
|---|---|---|---|---|
| unterminated quote | `null` (ask) | `errors` list | throws | throws |
| unterminated `$(` | `null` (ask) | `errors` list | throws | throws |
| `for ...` without `done` | `null` (ask) | `errors` list | throws | throws |
| `ls &&` | `null` (ask) | `errors` list | throws | throws |
| unterminated arithmetic | `null` (ask) | `errors` list | throws | throws |
| `{ ls` without `}` | `null` (ask) | `errors` list | throws | throws |
| `ls \| \| wc` | `null` (ask) | `errors` list | throws | throws |
| unterminated backtick | **parses** | `errors` list | throws | throws |
| here-document with no end | `null` (ask) | **parses** | **parses** | **parses** |
| function definition | `null` (ask) | parses | parses | parses |
| `[[ -f a ]] && ls` | `null` (ask) | parses | parses | parses |
| C-style `for ((...))` | `null` (ask) | parses | parses | throws |
| `<(ls)` | parses | parses | parses | throws |

**How an adapter makes this `ask`:**

1. If the parser throws, or `unbash` returns a non-empty `errors` list: `ask`.
2. Walk the tree with an allowlist of node types (see `UB_KNOWN` in the method script: command, pipeline, and-or, `for`, `while`, `if`, groups, redirects, words, parameter, command and arithmetic expansion, assignments). Any other node (`Case`, `Function`, `Coproc`, `Select`, test commands, process substitution, extended globs): `ask`.
3. A command whose program name is not a literal word: `ask`.
4. Treat a here-document without its end marker as `ask`. The three packages accept it. The current parser refuses it.

**Observation on the current parser.** It returns a tree for an unterminated backtick, where a real shell reports an error. I checked what the broker does with it: `apm-flow permissions explain implementer 'ls `gh pr merge 1'` gives `ask` (rule `needs:command/ls`), and the unit is marked as an unreadable substitution. The broker does not allow it, so this is not a fail-open.

## Deny cases

27 literal commands from the broker tests. Each parser must show the unit that a rule needs to see (for example `gh pr merge` inside `$(...)`).

| Parser | Cases that show the unit |
|---|---|
| `unbash` | 27 of 27 |
| `sh-syntax` | 27 of 27 |
| `bash-parser` | 27 of 27 |
| current `parseCommand` tree only | 20 of 27 |

The 7 cases that the current tree alone does not show are `(git push origin main)`, three command substitutions (`X=$(gh pr merge 1)` and two others), the `while` loop reading a credential file, `cat {a,../x}` and `$(which claude) -p hi`. The broker passes all of them because other layers (`subs`, `qrefs`, `expandLoop`, brace expansion) read them. **The 20-of-27 figure compares a tree with a whole broker and must not be read as a weakness of the broker.** The test suite shows that the broker denies all 25 deny cases today.

This test shows that a candidate **sees** the unit. It does not show that the broker, with the candidate in place, would **deny** the same cases. An adoption issue would need all existing deny tests to pass unchanged, with each candidate-only node mapped to `ask` (see the adapter above). Every deny case that the candidates read is read the same way as by the current parser: as a unit with the same words. The candidates read more broadly in the three forms at the end of the table above (here-document without end, function definition, `<(...)`).

## Causes of the 26 lines that still ask

The test for each line: judge every unit on its own with `explain`, using the units of `unbash`. A unit that asks alone is a rule cause. A line that the current parser does not return a tree for is a parser cause. A unit that asks only because it holds `$VAR` is a possible parser cause: the loop unroller may fix it.

| Cause | Lines | What stops them |
|---|---|---|
| Rule only (the parser reads the line) | 14 | `sed -i` (3 lines, one of them with a `cat >>` heredoc), `uniq` and `sleep` (supervisor), `ln -s` with `cd ..`, supervisor `jq`, `wc` and `apm-flow` calls on files in `/tmp` (5 lines), absolute-path `node` for a skill script with a `file://` URL (3 lines) |
| Both (the parser fails and a unit asks) | 11 | One row per line, so the sum is checkable: (1) subshell with a background job and `npm test`; (2) absolute-path `node` and `sed` with `$VAR`; (3) `npm` with an unquoted `$m`; (4) `npm` with a `$([ ... ])` argument; (5) `cd ..`, `md5`, `cmp`; (6) `cd ..` and `[`; (7) to (10) four `ffmpeg` lines with `$VAR` and `cd ..`; (11) `gh issue create` with a long body. 14 + 11 + 1 = 26. |
| Parser only | 1 | a nested `for` loop with `$(basename $f)` in the argument |

**A perfect parser settles 1 line of 26.** Two more lines may depend only on variables that the loop unroller could resolve (a loop over `"" "--motion reduce"` with an unquoted `$m`, and an `npm run screenshots` call with a `$([ ... ] && echo ...)` argument). So the upper bound is 3 of 26, and 4 if the line with the background subshell is counted. Even then the new parser must be paired with a unit-level rule.

The planner's table (`for` with `$d/*.png`, `sed -i`, `ffmpeg` after `cd`, `ln -s`) agrees with this result.

## Cost of adoption

- Replace `lex`, `cutHeredocs`, `parseCommand` and the helpers in `workflow/lib/parse-cmd.mjs`. The result has the fields `words`, `env`, `redirects`, `subs`, `qrefs`, `urefs`, `single` and `plain`. An adapter must supply them.
- Callers: `rules.mjs`, `denial-shape.mjs`, `explain.mjs`, `broker.mjs` (`prepare`) and `shell-loop.mjs` (`expandLoop` uses its own lexer).
- `expandLoop` and the variable rules (`qrefs`, `urefs`) stay. They are policy, not parsing.
- `sh-syntax` needs `init()` before the first parse and loads `main.wasm`. `decide` is synchronous, so only `sh-syntax/sync` fits.

## Recommendation and follow-up slices

**Keep the current parser** and fix the causes: close the rule gaps and extend the unroller. Reopen the parser question if, after #952 and #953, real requests are still blocked by the parser alone.

| Slice | Issue | Priority | Size |
|---|---|---|---|
| Broker rules for in-worktree commands that real requests still wait on (`sed -i`, `cmp`, `md5`, `[`, `ln -s`, `cd ..`) | #952 | P2 | M |
| Loop unroller: nested `for`, unquoted globs, `$(basename $var)` | #953 | P3 | S |
| Parser adoption with `unbash` behind a flag. **Not filed.** File only after a maintainer go. Requires the existing deny tests to pass unchanged. | none | P3 | L |

**Limits of this report.** The set has 38 lines from one day. 26 asks is a small sample. The counts of "rule" and "parser" causes use a per-unit judgment, which is an estimate for lines with variables. I did not run any line in a real shell, and I did not read the code of the three packages beyond the parts that I used.
