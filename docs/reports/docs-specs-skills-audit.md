# Audit: docs, specs and skills that disagree with the code

Issue: #2442. Audited commit: `68a5a797`. Date: 2026-12-29.

## Conclusions

1. The docs name real commands. I listed each `apm-flow <command>` in the active guides, the specs and the skills, and checked the names that looked unusual against `apm-flow help`. One command does not exist: `apm-flow config set` (`docs/configuration.md:57`). I did not check every flag.
2. The links are clean. `npm run lint` (links and anchors) and `npm run lint:skills` pass. A scan of every backticked repository path in the active pages finds no missing file. Two classes of page keep stale paths and are out of scope: the historical records, and `docs/design.md`.
3. The largest drift is in the configuration pages. `docs/configuration.md` lists four `verification` entries where the repository config has five. It tells the reader to run a command that does not exist. It contradicts itself, and `workflow/spec/config.md`, on who can set `submit.language`.
4. The minimum Node.js version differs in three places. `package.json` says 22.6. The setup check and doctor accept 22.0. Two pages say "22+": `docs/setup.md` and `skills/apm-setup/SKILL.md`.
5. The old config path `.github/apm.example.yml` stays in pages that tell a reader to read or edit the file. The repository has only `.github/apm/config.yml`. The code reads the new path first.
6. The writing rules fail most in the long specs. `ste-lint` finds 3.4 problems per 100 words in `workflow/spec/merge.md` (175 hard findings in 7,337 words) and 2.9 per 100 words in `workflow/spec/engine.md` (999 hard findings in 51,000 words). The skills and `agents/apm-verifier.md` stay near 0.4 to 0.6 per 100 words.
7. No existing issue covers these findings. #2248 (end of the compatibility window) and #2231 (config layout) are related. They do not fix the pages in this report.

## Evidence

### E1. Code and schema drift

| # | Where | Evidence | Impact |
|---|---|---|---|
| 1 | `docs/configuration.md:67` | The page says "four entries" and lists four. `apm-flow config` prints five `verification` names: `screenshots`, `motion`, `engine-trace`, `policy-diff`, `state-chart`. `motion` is missing. | A maintainer who reads the page does not know that a `client/**` change needs the `motion` artifact. `apm-flow artifacts` then fails a PR that the page said was complete. |
| 2 | `docs/configuration.md:57` | The page names `apm-flow config set report.language`. `apm-flow help` lists `config`, `config get`, `config explain`, `config check` and `config schema`. `workflow/lib/cli/config.mjs` has no `set` subcommand. The write command is `apm-flow settings set`. | A reader who types the command gets an error and does not learn how to change the board language. |
| 3 | `docs/configuration.md:59`, `workflow/spec/config.md:66`, `:189`, `:346`, `docs/board.md:133` | `configuration.md:24` and `config.md:346` say the home of `submit.language` is the repository file. `override add` refuses a new override of such a key. `configuration.md:59` and `config.md:189` say a local profile or a runtime override can replace it, and the board saves it to the active profile. `config.md:66` lists `submit` as scope "either". | A maintainer tries the override command in `configuration.md:59`, and the command refuses it. |
| 4 | `docs/setup.md:99` | The text says "Upgrading from a lander version". The lander role no longer exists (`workflow/spec/merge.md:3`). | A new reader does not know what a "lander version" is. |
| 5 | `docs/configuration.md:15`, `CONTRIBUTING.md:24`, `docs/configuration.md:105` | The first two pages say the old config path loads "until #2248". The third says it loads "until the next formal release". #2248 is open. | A reader cannot tell when the old path stops working. |

The schema keys: I searched `workflow/spec/config.md` for each top-level key of `apm-flow config schema`. Each key that I searched for appears in the spec. I did not compare the defaults of every key.

### E2. New-user setup path

| # | Where | Evidence | Impact |
|---|---|---|---|
| 6 | `package.json:79`, `README.md:53`, `README.zh-CN.md:53`, `docs/faq.md:36` against `workflow/lib/cli/setup.mjs:36`, `workflow/lib/doctor.mjs:354`, `docs/setup.md:7`, `skills/apm-setup/SKILL.md:5`, `:16`, `:29` | The engine field is `>=22.6`. The README and FAQ say 22.6. The setup check and doctor accept `[22, 0, 0]`. `docs/setup.md` and the setup skill say "22+". | A user on Node.js 22.0 to 22.5 passes `apm-flow setup` and doctor. Then `npm install -g` warns about the engine, and a command that needs 22.6 can fail. |
| 7 | `docs/setup.md:12`, `:24`, `:64` and `skills/apm-setup/SKILL.md:16` against `README.md:57` and `docs/setup.md:17` | The README pins the install to `v0.7.4`. The commands in `docs/setup.md` and in the setup skill install the default branch. `docs/setup.md:17` says to use the latest formal release. | A reader who copies the setup command gets unreleased code, and the paragraph below it says to use a release. |
| 8 | `docs/development.md:13`, `:345`, `docs/best-practices.md:77`, `docs/best-practices.zh-CN.md:77`, `workflow/lib/request.mjs:455` | Each text names `.github/apm.example.yml` as the file to read or edit. `.github` holds only `config.yml`. `loadUpstreamConfig` (`workflow/lib/request.mjs:58`) reads the new path first. The comment at `request.mjs:455` describes code that moved. | A new reader looks for a file that does not exist. |

I followed `README.md`, `docs/setup.md` and `skills/apm-setup/SKILL.md` against `workflow/lib/cli/setup.mjs`. The step order matches: tools, sign-in, repository, config, labels, skills, Paseo project, doctor, what is left. The setup skill uses the new path.

### E3. Links and anchors

- `npm run lint` passes. `scripts/check-links.mjs` reads every tracked Markdown file, so it covers `skills/` and `agents/`. It checks `#fragment` anchors.
- A scan of backticked repository paths in the active pages (`README*.md`, `CONTRIBUTING.md`, `docs/*.md`, `docs/architecture-v3`, `docs/project-eva`, `workflow/spec`, `skills`, `agents`) finds one missing path: `bin/apm-flow.mjs.bak` in `workflow/spec/permissions.md:159`. That text names the file as an example that must not count. It is not a defect.
- Historical records (`docs/architecture-v2/**`, `docs/workflow-kit-plan.md`, `docs/design.md`, `docs/reports/**`) name files that no longer exist. They are out of scope.

No slice is needed for this area.

### E4. Writing rules (`asd-ste100`)

I ran `ste-lint.py` with `--disable synonym-rotation`.

| File | Words | Hard findings | Findings per 100 words |
|---|---|---|---|
| `workflow/spec/merge.md` | 7,337 | 175 | 3.4 |
| `workflow/spec/engine.md` | about 51,000 | 999 | 2.9 |
| `skills/apm-work-issue/SKILL.md`, `agents/apm-verifier.md`, `skills/apm-setup/SKILL.md` | 10,411 | 29 | 0.4 |
| Other skills and the `apm-work-issue` references | 9,145 | 37 | 0.6 |
| `docs/setup.md` | 1,765 | 18 | 1.6 |

Examples: `merge.md:9` has one sentence of 111 words. `engine.md` has paragraphs that hold one sentence of more than 100 words each. The semicolon appears in most hard findings.

Impact: the two specs are the pages that agents read most. A model can misread a 100-word sentence with six clauses.

### E5. Cross-page contradictions

The contradictions found are rows 3, 5, 6 and 7 above. I found no other fact that two pages state differently. I did not check every default value against the code (for example the kit cap per role in `workflow/spec/config.md:217`). A later audit can cover it.

## Follow-up slices

Priority is the value to the user. Size follows the labels of the repository.

| # | Title | Priority | Size | Files |
|---|---|---|---|---|
| 1 | Docs: fix the configuration guide (`config set`, five verification entries, `submit.language` home) | P1 | S | `docs/configuration.md`, `workflow/spec/config.md`, `docs/board.md` |
| 2 | Setup: one minimum Node.js version in code and in docs | P2 | S | `workflow/lib/cli/setup.mjs`, `workflow/lib/doctor.mjs`, `docs/setup.md`, `skills/apm-setup/SKILL.md`, `test/` |
| 3 | Docs: replace the old config path where the text tells a reader to read or edit the file | P2 | S | `docs/development.md`, `docs/best-practices.md`, `docs/best-practices.zh-CN.md`, `workflow/lib/request.mjs`, `docs/configuration.md`, `CONTRIBUTING.md` |
| 4 | Spec: rewrite `workflow/spec/merge.md` to the writing rules | P2 | M | `workflow/spec/merge.md` |
| 5 | Docs: remove "lander version" and pin the install command to the release in the setup pages | P3 | S | `docs/setup.md`, `skills/apm-setup/SKILL.md` |
| 6 | Spec: rewrite `workflow/spec/engine.md` to the writing rules, one section for each PR | P3 | L | `workflow/spec/engine.md` |
| 7 | Skills: split the 29 long sentences and semicolons in the skills and the verifier agent | P3 | S | `skills/*/SKILL.md`, `agents/apm-verifier.md` |

Slice 3 includes the end date of the compatibility window: say "until the next formal release" on every page, or name #2248 on every page.

Slices 5 to 7 are P3. They are not filed.

## Out of scope

This report fixes no finding. It changes no config key, no state layout and no setting of the runner comparison (#2270).
