#!/usr/bin/env node
// apm-flow: the APM workflow kit's CLI. `apm-flow help` lists the commands.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { ignore } from "../shared/ignore.mjs";
import * as agy from "../workflow/lib/agysettings.mjs";
import * as ci from "../workflow/lib/ci.mjs";
import { activeProfile, CONFIG_PATH, configStore, NO_PROFILE, ensureIgnored, EXAMPLE_PATH, identitySettings, isTracked, KIT_ROOT, loadConfig, memoryFile, primaryRoot, repoCheckNames, repoRoot, SCHEDULE_JOBS } from "../workflow/lib/config.mjs";
import * as v2 from "../workflow/lib/config/commands.mjs";
import { actor } from "../workflow/lib/config/store.mjs";
import YAML from "yaml";
import { defaultProbe, failures, formatDoctor, identityChecks, runDoctor } from "../workflow/lib/doctor.mjs";
import * as policy from "../workflow/lib/policy.mjs";
import * as feedback from "../workflow/lib/feedback.mjs";
import * as overseer from "../workflow/lib/overseer.mjs";
import { makeGh } from "../workflow/lib/github.mjs";
import { hooks } from "../workflow/lib/hooks.mjs";
import * as ident from "../workflow/lib/identity.mjs";
import { token, WRAPPER_DIR } from "../workflow/lib/identity.mjs";
import { CLI_COMMANDS, lintAll } from "../workflow/lib/lint.mjs";
import { applyLocalPermissions, initPermissions, PERMISSION_PROVIDERS, permissionLocation, permissionRunCwd, readPermissions, supportsLocalPermissions } from "../workflow/lib/permissions.mjs";
import { audit, issueState, labelsCheck, labelsSync, pool, prLabel, promote } from "../workflow/lib/ops.mjs";
import { discoverableProviders, parseTarget, providerNames, resolveProvider, roleProviders } from "../workflow/lib/providers.mjs";
import { describeSize, DISPATCH_ROLES, EFFORT_LEVELS, effortForRole, isMaintainer, MODEL_ROLES, modelChoice, modelListForRole, resolveTier } from "../workflow/lib/protocol.mjs";
import { addEntry, checkMemory, collectProposals, SECTIONS, TEMPLATE as MEMORY_TEMPLATE } from "../workflow/lib/memory.mjs";
import * as envelope from "../workflow/lib/report.mjs";
import * as corrections from "../workflow/lib/corrections.mjs";
import * as mcp from "../workflow/lib/mcp.mjs";
import * as repos from "../workflow/lib/repos.mjs";
import * as review from "../workflow/lib/review.mjs";
import * as schedule from "../workflow/lib/schedule.mjs";
import * as skills from "../workflow/lib/skills.mjs";
import { formatProposal, proposeBaseline } from "../workflow/lib/stack.mjs";
import * as stats from "../workflow/lib/stats.mjs";
import { formatQuality, qualityStats, readQualityInputs } from "../workflow/lib/quality.mjs";
import { describeVerdict, sweepVerdicts, syncVerdict } from "../workflow/lib/verdict.mjs";
import { readJson, repoSlug, stateDir } from "../workflow/lib/state.mjs";
import { formatSummary, needsUser, scan, summarize } from "../workflow/lib/status.mjs";
import { report } from "../workflow/lib/notify.mjs";
import { admit, formatAdmit, gatherAdmitContext, runtimeGates } from "../workflow/lib/engine/admit.mjs";
import { attentionRuns, cliEngine, formatAsks, formatDecision, formatDecisions, formatEngineStatus, formatPromotion, formatRun, recentPromotions } from "../workflow/lib/engine/cli.mjs";
import { botGh } from "../workflow/lib/engine/publisher.mjs";
import { describeMerge, formatMergeQueue, mergeNow, readMergeQueue, recentMerges } from "../workflow/lib/engine/merge.mjs";
import * as engineDecisions from "../workflow/lib/engine/decisions.mjs";
import { ACTIVE_STATES, listRuns as listEngineRuns, RUN_ROLES, RUN_STATES } from "../workflow/lib/engine/runs.mjs";
import * as engineSignals from "../workflow/lib/engine/signals.mjs";
import { freshSnapshot, readSnapshot, snapshotAge, snapshotGh } from "../workflow/lib/engine/snapshot.mjs";
import { answerOverseerPermission } from "../workflow/lib/engine/overseer.mjs";
import { askStats, formatAskStats } from "../workflow/lib/engine/asktimeout.mjs";
import * as permExplain from "../workflow/lib/explain.mjs";
import { pushPrAssets } from "../workflow/lib/prassets.mjs";
import * as webhook from "../workflow/lib/webhook.mjs";
import { brokerPass, tick as engineTick } from "../workflow/lib/engine/tick.mjs";
import { cancelRun, handOffRun, requeueStoppedRuns, retryRun, stopRunsForHardOff } from "../workflow/lib/engine/control.mjs";
import { panelState, pendingPermissions } from "../workflow/lib/engine/panel.mjs";
import { answerPermission } from "../workflow/lib/engine/permissions.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { readRun } from "../workflow/lib/engine/runs.mjs";
import { connectEngine, paseoBackend } from "../workflow/lib/engine/backends/paseo.mjs";
import { describeJob, queueStart, START_ROLES, startJob } from "../workflow/lib/engine/launcher.mjs";
import { backlogBudget, formatQuota, profileProviders, quotaCheck, quotaSettingsFor, readUsage } from "../workflow/lib/engine/quota.mjs";
import { recoveryProviderStatus } from "../workflow/lib/engine/recovery.mjs";
import { checkpoint, overseerStart } from "../workflow/lib/engine/session.mjs";
import { readNarrative, readWatch, writeNarrative } from "../workflow/lib/engine/watch.mjs";
import { preflight as runPreflight } from "../workflow/lib/preflight.mjs";

const HELP = `apm-flow ${skills.VERSION}: the APM agent workflow kit

Setup
  setup [--provider <a,b>] [--prune-labels] [--dry-run]
                                            set up this machine and repository in one go: checks the tools and the
                                            GitHub sign-in, then init, labels sync (--prune with --prune-labels),
                                            skills install (for the given or installed agent CLIs) and doctor; stops
                                            with the exact command at anything that needs you, and ends with what is left
  init [--maintainer <login>] [--force]     write ${EXAMPLE_PATH} (shared), issue forms and PR template, and
                                            create and activate your local profile "default" when none is active
  init --propose [--json]                   detect the stack and print proposed checks, a CI workflow and lint
                                            presets; writes nothing
  init --checks                             add the proposed checks to ${EXAMPLE_PATH} when it has none
  init --ci [--force]                       write the proposed CI workflow when it is missing (--force replaces it)
  config [--json] [--sources]              the effective config: ${EXAMPLE_PATH}, then the active local profile,
                                            then runtime overrides; --sources names the layer behind every value
  config get <key> [--json]                 one effective value
  config explain <key> [--json]             the chain of values for a key, layer by layer, and which one wins
  config check [--json]                     schema and coherence check of every layer; exit 1 on an error
  config schema                             the config's JSON Schema
  profile ls|list [--json]                  local profiles (* active) and the repository's templates
  profile show [<name>|repo:<name>] [--json]
                                            a profile's or template's file (default: the active profile)
  profile use <name> [--by <login>]         switch the active profile in one step (recorded)
  profile new <name> [--from repo:<template>|<local>] [--force]
                                            create a local profile: empty, or a copy of a template or another profile
  profile set <name> <key> <value> | unset <name> <key>
                                            edit a local profile, validated before writing, comments kept
  profile edit <name> --changes <json>      several keys in one validated write ({"key": value, "other": null};
                                            null removes a key)
  profile diff <a> [<b>] [--json]           compare two profiles (repo:<template> too), or one with the effective
                                            config now
  profile save <name> [--force]             save what is in effect now (profile and overrides) as a local profile
  profile export <name>                     print a profile as a template file, for a PR
  override add <key> <value> [--for <dur>|--until <time>] --reason <text>
                                            change a run-policy value for a while (runtime layer)
  override ls [--json] | rm <id>            list or remove overrides
  pause [--no-new | --now] [--provider <p>] [--for <dur>|--until <time>] [--reason <text>]
                                            graceful off (drain: live runs finish and report, nothing new starts);
                                            --no-new stops picking new issues from PendingPick/Backlog while letting
                                            in-flight issues and PRs finish revise, verify and merge; --now is hard off
                                            (cancel and archive live runs, keeping worktrees and queue); --provider
                                            pauses one provider (admit refuses it and falls back)
  resume [--provider <p>] [--all] [--restart-stopped | --drop-stopped] [--drop <run,...>]
                                            lift the off state or provider pause; after a hard off, stopped runs are
                                            requeued as continuations unless --drop-stopped (or --drop) is passed
  defer <issue> --reason <text> [--for <dur>|--until <time>|--until-label <glob>]
                                            keep an issue out of the pool, with a reason; --until-label clears
                                            itself once the issue has a matching label
  undefer <issue>                           remove the issue's deferral
  rules add <text> [--for <dur>|--until <time>] [--scope <text>] | ls [--json] | rm|done <id>
                                            standing maintainer instructions
  runtime ls [--json] [--all] | prune       every runtime entry with its expiry; prune drops expired ones
  runtime allow --run <id>|--role <role> --for <dur>|--until <time> --reason <text>
                                            let the broker approve what would wait for you (Tier 0 invariants and
                                            deny rules still hold); always expires
  runtime rm <id> | extend <id> --for <dur>|--until <time>
                                            release any runtime entry, or move its expiry
  migrate [--apply] [--force] [--name <profile>] [--json]
                                            one-time import from v1: ${CONFIG_PATH} into a local profile (default
                                            "default", made active), PAUSED*, deferred.txt, holds/ and override*.json
                                            into runtime entries, open agents.md lines into runs in state lost; dry
                                            run unless --apply; keeps a backup and never deletes the old files
  repos [list] [--json] [--scan <dir>]...   list APM repositories on this machine from the registry and optional scan roots
  mcp list [--json] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe]
                                            inventory MCP servers across APM repositories and providers with auth state
  model [<issue>|<role>] [--provider <name>] [--effort <level>] [--json]
                                            the model to start an agent with: for an issue (its implementer) or
                                            a role (verifier, reviewer, planner, setup); "(default)" when none.
                                            Without an argument, the tiers, efforts, permissionMode and roles.
                                            --json includes the resolved effort and permissionMode
  doctor [--json] [--offline]               check every requirement, including the engine's preflight (Paseo version,
                                            hook paths, compiled policies, engine health); exits 1 with a fix per
                                            failure
  permissions init <agy|claude|codex|codebuddy|muse> [--example]
                                            create an empty local permission profile, or one compiled from the
                                            implement policy (--example)
  permissions path <agy|claude|codex|muse>   locate this repository's local permission profile
  permissions policy [<role>] [--provider <name>] [--cwd <dir>] [--json]
                                            a role's permission policy (read, review, implement, overseer)
                                            compiled for a provider: its capabilities, mode and the settings or
                                            sandbox arguments; without <role>, one line per role. Exit 1 on a problem
  permissions explain <role> '<command>' | <role> --tool <name> [--input <json>] [--provider <name>] [--cwd <dir>] [--json]
                                            what the broker would do with a request, without running it: the
                                            decision, the tier and rule behind it, how it parses and which capability
  permissions replay [--since <time>] [--cwd <dir>] [--json]
                                            the requests that waited for you (events.jsonl) again under today's rules
                                            and grants: what is now allowed, denied, or would still ask
  permissions ls [--json]                   permission grants ("always allow"), applied under every profile
  permissions grant --role <role|*> --pattern <glob> [--for <dur>|--until <time>] [--reason <text>]
                                            record a grant
  permissions revoke <id>                   remove a grant
  permissions run <claude|codex|muse> -- <native arguments...>
                                            launch that provider with this repository's local profile
  skills install|update|uninstall|list --provider <name> [--scope user|project] [--force]
  labels sync [--prune] [--dry-run]         make GitHub labels match the config
  labels check [--json]                     labels and every issue against the rules
  schedule install|uninstall <job...>       ${SCHEDULE_JOBS.join(", ")} (launchd on macOS, systemd on Linux)
  schedule print <job> [--format launchd|systemd|cron]
  hooks install|uninstall|status --provider claude [--scope user|project]
                                            the optional overseer guard (providers with PreToolUse hooks)
  identity guide [--name <app>] [--org <org>]
                                            what is left to give agents a bot identity (a GitHub App), with
                                            a link that creates the App with every field filled in
  identity prompt [--name <app>] [--org <org>]
                                            the same steps as a prompt for an agent that can use your browser
  identity keys --slug <app> [--client-id <id>] [--pem <file>]
                                            check the App's key with GitHub, save it for this repository (mode
                                            600) and set identity: app in your active local profile; pass --client-id for
                                            private Apps (GitHub only serves public Apps at GET /apps/<slug>), and
                                            the newest <app>.*.private-key.pem in Downloads is found by default
  identity session [--shell [--profile <file>]] [--provider <name>]
                                            put the agent-aware gh/git wrapper first on PATH: --shell configures your
                                            shell profile (and Paseo launcher) for all providers (claude, agy, codex),
                                            staying transparent in human shells; --provider claude also writes
                                            .claude/settings.local.json
  identity run -- <command...>              run any agent CLI with the gh/git wrapper first on PATH and APM_IDENTITY=app
  identity path|token [--optional]          the GitHub App wrapper dir, or a token (identity: app)
  identity check [--json] [--offline]       who agents write to GitHub as: the identity checks of doctor alone;
                                            exit 1 on a failure
  memory path|check                         the verifier memory file, and its size and sections
  memory add --section <${Object.keys(SECTIONS).join("|")}> [--] "<entry>"
  memory collect --pr <n>|--issue <n>       add the lessons a verifier proposed in its latest apm:report comment

Work
  status [--json] [--fast]                  what needs whom; exit 1 when the maintainer is needed. Reads the engine's
                                            GitHub snapshot while it is under 2 minutes old, the run registry (live
                                            runs, and runs lost, failed or ended without a report), runtime pauses
                                            and holds, and open decision requests
  pool                                      PendingPick issues not deferred, then ranked Backlog candidates when
                                            capacity and quota (Paseo usage) allow
  promote <issue> [--provider <name>]       move a Backlog candidate to PendingPick with an apm:promoted
                                            comment (--provider picks the comment prefix)
  hold <issue|pr> --reason <text> [--for <dur>|--until <time>]
                                            keep the engine from starting work on an issue or PR (a runtime hold entry)
  hold release <issue|pr>                   remove its hold
  hold ls|list [--json]                     active holds
  overseer start [--force]                  one command to start an overseer session: claim (only overseer.json changes;
                                            refused while another overseer is online unless --force; the same Paseo
                                            session resumes its claim), then print the
                                            effective profile, active rules, open decisions, live runs, preflight and a
                                            one-screen summary from the engine's snapshot
  overseer checkpoint                       before ending a turn: exit 1 while a decision request is unanswered
  overseer claim [--id <yours>] [--force] | release <id> | status
                                            refresh (--id), take or release the claim; status names the holder and the
                                            overseer agent the engine briefs
  overseer say --now <text> --stuck <text> --needs <text>
                                            the overseer's status for the maintainer, in plain words: what runs, what
                                            is stuck and why, what the maintainer needs to do (the board's APM panel)
  overseer watch [--json]                   what the engine sees now: stalls, slow turns, quota waits, idle work,
                                            unanswered decisions, red CI with no turn, no-report rates, merges
  merge <pr> [--paseo] [--json]             merge an approved PR the way the engine does: only when a maintainer
                                            approved its head, no verifier Fail is on it and its checks are green;
                                            then the cleanup (branch, issue, labels, memory, the merged event; with
                                            --paseo the issue's agents are archived too; without it the engine
                                            host archives them once the issue is closed). Exit 3 when not ready
  start <role> <n> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <level>]
        [--force] [--json]
                                            ask the engine to start a run: queues the job, which the engine admits
                                            and starts on its next tick (it starts no process itself). <n> is the
                                            issue for implementer and planner, the PR for verifier;
                                            an implementer with --pr is a revise
  admit --role <role> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <level>]
        [--force] [--continue] [--json] [--dry-run]
                                            every gate a run would pass before it starts (runtime pauses, holds and
                                            deferrals, one run per target, capacity per role, dependencies, the
                                            plan gate for a new implementer, provider policy), in one place, and the provider, model, thinking and permission
                                            it would get; starts nothing. Exit 0 admitted, 3 refused
  decide <id> <option> [--note <text>] [--by <login>]
                                            answer an engine decision request (stalled: the overseer or the
                                            maintainer; implementer-handoff: the maintainer only)
  decide recommend <id> <option> --why <text>
                                            store the overseer's recommendation on an open decision (shown in the
                                            brief and on the board; it answers nothing)
  decide list [--all] [--json]              open decision requests (--all: answered ones too)
  decide show <id> [--json]                 one decision, open or answered, with its options and answer
  engine tick [--no-refresh] [--snapshot-max-age <sec>] [--paseo] [--json]
                                            one engine pass: refresh the GitHub snapshot (one GraphQL query; skipped
                                            when --no-refresh is set or --snapshot-max-age <sec> finds a fresh cached
                                            snapshot.json), reconcile runs, collect and publish reports (bot identity),
                                            route, start admitted work (including a verifier for a PendingReview PR
                                            without one), queue signals and write engine.json. Only with --paseo (the
                                            board's engine host) does it start Paseo agents; without it admitted work
                                            becomes a ready signal
  engine status [--json]                    engine health, snapshot age, runs by state, queue, signals, decisions
  engine runs [--all] [--state <s,...>] [--json]
                                            the run registry: live runs and those needing attention (--all: every
                                            run; --state: only runs in those states)
  engine asks [--json]                      pending permission requests of every run and of the overseer
  engine signals [--all] [--json]           pending signals in the durable queue (--all: acked ones too)
  engine panel                              the board's status panel as JSON: health, overseer, preflight, profile,
                                            runtime, what waits on the maintainer, runs, capacity, providers
  engine run <id> [--json]                  one run and its events
  engine cancel <run> | retry <run> [--by <login>]
                                            cancel a live run (its agent is archived) or queue the next attempt of
                                            a failed, lost, no_report or cancelled run
  engine handoff <run> [--to <provider>] [--json] [--by <login>]
                                            hand a run waiting for quota to another provider of the profile (default:
                                            the first with quota); an implementer's issue is re-pinned there
  engine permission <run> <request> deny|once|always [--by <login>]
                                            answer a permission request the broker left to the maintainer; always
                                            writes a grant applied under every profile
  engine ack <key>... [--by <who>]          ack queued signals
  pr-assets push <pr> <file...> [--agent <name>]
                                            put screenshots on the pr-assets branch under pr-<pr>/ and print the
                                            URLs that render inline in the PR description
  webhook secret                            print a random 64-character secret for the board's webhook
  webhook setup --url <payload url> [--repo <owner/name>]... [--secret-stdin]
                                            create the repository webhook, or rewrite every one with that URL, with the listener's events and
                                            application/json; the secret comes from APM_WEBHOOK_SECRET or stdin
  webhook status [--url <payload url>] [--repo <owner/name>]... [--json]
                                            per repository: its hook, whether it is set up right, the newest delivery;
                                            exits 1 when a repository has no hook or a wrong one
  pr-label <pr> <Working|PendingDesign|PendingReview|Blocked|none>
                                            set the PR's state label, then its verdict label (Verdict:Pass or
                                            Verdict:Fail only for a verifier report on its current head)
  verdict [<pr>]                            set the PR's verdict label from the verifier reports on its
                                            current head (Verdict:Pass, Verdict:Fail, or neither); without
                                            <pr>, every open PR that carries a verdict label
  issue-state <issue> <state>               move an issue to one state label and drop its other state labels (the
                                            only way to change an issue's state; never add or remove them by hand)
  ci <pr> [--timeout <minutes>] [--head <sha>] [--json]
                                            wait for CI on the PR's head commit (default 30 min); exit 0 pass or
                                            no CI (seen after 3 min), 1 failed, 3 still running. For maintainers;
                                            in-flow agents read gh pr checks instead. Run in the PR branch's
                                            checkout, it first waits until the PR's head is your HEAD (or --head)
  audit [--dry-run] [--fix]                tick tracker checklists, report label problems, sync Status (writes need --fix)
  report [--force] [--dry-run]              notify when what needs the maintainer changed, or the engine stalled
  report parse [--pr <n>|--issue <n>] [--role <role>] [--since <iso>] [--run <id>] [--json]
                                            validate an apm-report block (stdin, or the latest trusted apm:report
                                            comment) and print its routing line (a missing v or next is filled in;
                                            a wrong next is an error). Reads only: the engine records and publishes
  report template --role <r> --status <s> [--issue <n>] [--pr <n>] [--head <sha>]
                                            print a valid apm-report block to fill in (--head: the PR head
                                            a verifier checked, required in its pass and fail; or the head
                                            an implementer handed over)
  quota [--json]                            each provider of the active profile: its usage windows from Paseo (cached by
                                            the engine every tick), the pause threshold and any provider pause
  quota set [--enabled true|false] [--pause <1-100>] [--backlog <1-100>] [--provider <name>]
                                            update quota settings in your active local profile
  corrections <pr>                          check the PR body's Corrections and Reviewer findings tables: every row names
  corrections --body-file <f> [--base <ref>]  a check (lint, type, test, doctor, api) or \`none: <reason>\`; exit 1
                                            with the problems listed. The second form reads a draft body from <f>
                                            and the changed files from the local diff against <ref>
  review plan [--base <ref>] [--json]       split the change into review slices, each with a provider and tool
  agy-settings --role <role> [--cwd <dir>]  write the agy permission rules for a role's headless run in <dir>
                                            (default: here): the kit's rules plus .github/apm/agy-settings.json's
                                            additions; print the file to pass as agy --settings <file>
  state                                     print this repository's state directory
  stats [--since <7d|12h|date|all>] [--by role|issue|provider|model|run] [--quality [--limit <n>]] [--json]
                                            runs, active time, tokens and an API-equivalent cost per agent role
                                            (default --since 30d --by role), read from the Claude Code and Codex
                                            transcripts on this machine; nothing is recorded. --json lists every run.
                                            --quality adds the inner-loop metrics read from GitHub (reverts, hotfixes,
                                            escaped bugs, corrections and their checks, verifier fail reasons)

Maintenance
  feedback <bug|feature|feedback> --title <title> [--body-file <path|->] [--no-env] [--dry-run] [--] [<text>...]
                                            file a public issue on apm-flow's own repository (not this one),
                                            in Triage, with versions unless --no-env; --dry-run only prints it
  lint                                      lint the kit's own skills and agents
  version`;

const argv = process.argv.slice(2);
// Flags and options are looked up only before `--`; everything after it is positional.
const flagIndex = (name) => {
  const i = argv.indexOf(name);
  const end = argv.indexOf("--");
  return end >= 0 && i > end ? -1 : i;
};
// Positional arguments from index `from`, without the `--` separator.
const positional = (from) => {
  const a = argv.slice(from);
  const i = a.indexOf("--");
  if (i >= 0) a.splice(i, 1);
  return a;
};
const flag = (name) => {
  const i = flagIndex(name);
  if (i < 0) return false;
  argv.splice(i, 1);
  return true;
};
const option = (name, fallback) => {
  const i = flagIndex(name);
  if (i < 0) return fallback;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
// Every value of a repeatable option (`--scan a --scan b`), removed from argv.
const options = (name) => {
  const out = [];
  for (let i = flagIndex(name); i >= 0; i = flagIndex(name)) {
    out.push(argv[i + 1]);
    argv.splice(i, 2);
  }
  return out;
};
const fail = (msg) => {
  console.error(msg);
  process.exit(2);
};

// The flags each command accepts (true: takes a value), keyed by "command sub" or "command". Anything else is a usage
// error before the command runs, so an unsupported flag never reaches a command that writes (`labels sync --help`
// once ran the sync).
const FLAGS = {
  init: { "--maintainer": true, "--force": false, "--propose": false, "--json": false, "--checks": false, "--ci": false },
  doctor: { "--json": false, "--offline": false },
  "permissions init": { "--example": false },
  config: { "--json": false, "--sources": false },
  "config get": { "--json": false },
  "config explain": { "--json": false },
  "config check": { "--json": false },
  "config schema": {},
  profile: { "--json": false, "--by": true },
  "profile new": { "--from": true, "--force": false, "--by": true },
  "profile save": { "--force": false, "--by": true },
  "profile edit": { "--changes": true, "--by": true },
  override: { "--for": true, "--until": true, "--reason": true, "--by": true, "--json": false },
  pause: { "--now": false, "--no-new": false, "--auto-resume": false, "--no-auto-resume": false, "--provider": true, "--for": true, "--until": true, "--reason": true, "--by": true },
  resume: { "--provider": true, "--all": false, "--restart-stopped": false, "--drop-stopped": false, "--drop": true, "--by": true },
  defer: { "--reason": true, "--for": true, "--until": true, "--until-label": true, "--by": true },
  undefer: { "--by": true },
  rules: { "--for": true, "--until": true, "--scope": true, "--reason": true, "--by": true, "--json": false },
  runtime: { "--json": false, "--all": false, "--by": true },
  "runtime allow": { "--run": true, "--role": true, "--for": true, "--until": true, "--reason": true },
  "runtime extend": { "--for": true, "--until": true, "--by": true },
  "permissions ls": { "--json": false },
  "permissions explain": { "--tool": true, "--input": true, "--provider": true, "--cwd": true, "--json": false },
  "permissions replay": { "--since": true, "--cwd": true, "--json": false },
  "permissions grant": { "--role": true, "--pattern": true, "--reason": true, "--for": true, "--until": true, "--provider": true, "--by": true },
  "permissions revoke": { "--by": true },
  migrate: { "--apply": false, "--force": false, "--name": true, "--json": false, "--by": true },
  repos: { "--json": false, "--scan": true },
  "repos list": { "--json": false, "--scan": true },
  mcp: { "--json": false, "--provider": true, "--repo": true, "--scan": true, "--no-probe": false },
  "mcp list": { "--json": false, "--provider": true, "--repo": true, "--scan": true, "--no-probe": false },
  model: { "--provider": true, "--effort": true, "--json": false },
  skills: { "--provider": true, "--scope": true, "--force": false },
  "labels sync": { "--prune": false, "--dry-run": false },
  "labels check": { "--json": false },
  status: { "--json": false, "--fast": false },
  promote: { "--provider": true },
  hold: { "--reason": true, "--for": true, "--until": true, "--by": true },
  "hold release": { "--by": true },
  "hold ls": { "--json": false },
  "hold list": { "--json": false },
  overseer: { "--force": false, "--id": true },
  "overseer say": { "--now": true, "--stuck": true, "--needs": true },
  "overseer watch": { "--json": false },
  merge: { "--paseo": false, "--json": false },
  admit: { "--role": true, "--issue": true, "--pr": true, "--phase": true, "--provider": true, "--model": true, "--effort": true, "--force": false, "--continue": false, "--json": false, "--dry-run": false },
  decide: { "--note": true, "--by": true },
  "decide list": { "--all": false, "--json": false },
  "decide show": { "--json": false },
  "decide recommend": { "--why": true, "--by": true },
  engine: { "--json": false },
  "pr-assets push": { "--agent": true },
  "webhook setup": { "--url": true, "--repo": true, "--secret-stdin": false },
  "webhook status": { "--url": true, "--repo": true, "--json": false },
  "engine broker": { "--paseo": false, "--agent": true, "--json": false },
  "engine tick": { "--no-refresh": false, "--snapshot-max-age": true, "--paseo": false, "--json": false },
  "engine status": { "--json": false },
  "engine runs": { "--all": false, "--state": true, "--json": false },
  "engine asks": { "--json": false },
  "engine signals": { "--all": false, "--json": false },
  "engine ack": { "--by": true },
  "engine panel": { "--json": false },
  "engine run": { "--json": false },
  "engine retry": { "--by": true },
  "engine cancel": { "--by": true },
  "engine handoff": { "--by": true, "--to": true, "--json": false },
  "engine permission": { "--by": true },
  start: { "--issue": true, "--pr": true, "--phase": true, "--provider": true, "--model": true, "--effort": true, "--force": false, "--json": false },
  "identity facts": { "--slug": true },
  "identity check": { "--json": false, "--offline": false },
  "permissions policy": { "--provider": true, "--cwd": true, "--json": false },
  "identity guide": { "--name": true, "--org": true },
  "identity prompt": { "--name": true, "--org": true },
  "identity keys": { "--client-id": true, "--pem": true, "--slug": true },
  setup: { "--provider": true, "--prune-labels": false, "--dry-run": false },
  "identity session": { "--provider": true, "--shell": false, "--profile": true },
  "identity token": { "--optional": false },
  "identity run": {},
  audit: { "--dry-run": false, "--fix": false },
  ci: { "--timeout": true, "--head": true, "--json": false },
  report: { "--force": false, "--dry-run": false },
  "report parse": { "--pr": true, "--issue": true, "--json": false, "--role": true, "--since": true, "--run": true },
  "report template": { "--role": true, "--status": true, "--issue": true, "--pr": true, "--head": true },
  quota: { "--json": false },
  "quota set": { "--enabled": true, "--pause": true, "--backlog": true, "--provider": true, "--json": false },
  corrections: { "--body-file": true, "--base": true },
  review: { "--base": true, "--json": false },
  "agy-settings": { "--role": true, "--cwd": true },
  stats: { "--since": true, "--by": true, "--json": false, "--quality": false, "--limit": true },
  schedule: { "--format": true },
  hooks: { "--provider": true, "--scope": true },
  memory: { "--section": true, "--pr": true, "--issue": true },
  feedback: { "--title": true, "--body-file": true, "--no-env": false, "--dry-run": false },
};

// The HELP lines for one command, with their continuation lines.
function usage(cmd) {
  const lines = HELP.split("\n");
  const out = [];
  lines.forEach((l, i) => {
    if (l !== `  ${cmd}` && !l.startsWith(`  ${cmd} `)) return;
    out.push(l);
    for (let j = i + 1; /^ {6,}\S/.test(lines[j] || ""); j++) out.push(lines[j]);
  });
  return out.length ? `Usage:\n${out.join("\n")}` : HELP;
}

// --help/-h prints the command's usage and exits 0; an unknown flag exits 2. Both before anything runs.
function checkArgs(cmd, args) {
  const allowed = FLAGS[`${cmd} ${args[0]}`] || FLAGS[cmd] || {};
  const bad = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "--help" || a === "-h") {
      console.log(usage(cmd));
      process.exit(0);
    }
    if (!/^--[a-z]|^-[a-zA-Z]$/.test(a)) continue; // "- rule" or "-5" is a value, not a flag
    if (!(a in allowed)) bad.push(a);
    else if (allowed[a]) {
      // An option's value never looks like a flag: `--title --dry-run` must not eat --dry-run (it once filed for real).
      const v = args[i + 1];
      if (v === undefined || v === "--" || /^--[a-z]|^-[a-zA-Z]$/.test(v)) fail(`apm-flow ${cmd}: ${a} needs a value${v === undefined || v === "--" ? "" : `, not the flag ${v}`}\n${usage(cmd)}`);
      i++;
    }
  }
  if (bad.length) fail(`apm-flow ${cmd}: unknown flag ${bad.join(", ")} (put \`--\` before a value that starts with -)\n${usage(cmd)}`);
}

const loadRepoConfig = (root = repoRoot()) => {
  const config = loadConfig(root);
  repos.tryRegisterRepo(config.root);
  return config;
};
const ctx = () => {
  const config = loadRepoConfig();
  return { config, gh: makeGh(config.root) };
};
// Config v2 commands (workflow/lib/config/commands.mjs): the store of this checkout, the login to record, output.
const v2ctx = () => {
  const root = repoRoot();
  let primary = null;
  try {
    primary = primaryRoot(root);
  } catch (e) {
    ignore("no primary checkout found: primary stays null", e);
  }
  return { root, primary, store: configStore(root) };
};
const byLogin = (root) => {
  const given = option("--by");
  let maintainers = [];
  try {
    maintainers = loadConfig(root).maintainers;
  } catch (e) {
    ignore("config cannot be loaded: no maintainers are known for the actor", e);
  }
  return actor({ by: given, maintainers });
};
function emit(cmd, run) {
  let r;
  try {
    r = run();
  } catch (e) {
    if (e.usage) fail(`apm-flow ${cmd}: ${e.message}\n${usage(cmd)}`);
    console.error(e.message);
    process.exit(1);
  }
  if (r.json !== undefined) console.log(JSON.stringify(r.json, null, 2));
  else if (r.out) console.log(r.out);
  if (r.exit) process.exit(r.exit);
}
const timing = () => ({ for: option("--for"), until: option("--until"), untilLabel: option("--until-label") });

// One command for a new machine and repository: everything a script can do, in order, idempotent. It stops at the
// first thing that needs a person, with the exact command, and ends with what is left (judgment for the apm-setup
// skill, the bot identity). Each step runs the same apm-flow command a person would.
async function setupCommand() {
  const dryRun = flag("--dry-run");
  const pruneLabels = flag("--prune-labels");
  const wanted = option("--provider", null);
  const self = (args) => spawnSync(process.execPath, [process.argv[1], ...args], { encoding: "utf8" });
  const indent = (t) => (t || "").trim().split("\n").filter(Boolean).map((l) => `       ${l}`).join("\n");
  const ok = (title, detail) => console.log(`ok   ${title}${detail ? `\n${indent(detail)}` : ""}`);
  const stop = (title, todo) => {
    console.log(`STOP ${title}\n${indent(todo)}\n\nDo that, then run apm-flow setup again: what it already did is kept.`);
    process.exit(1);
  };
  // A version only from a command that ran and succeeded: a stub that fails (macOS's git without developer tools)
  // counts as missing.
  const version = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8" });
    if (r.error || r.status !== 0) return null;
    return ((r.stdout || "") + (r.stderr || "")).match(/(\d+\.\d+(\.\d+)?)/)?.[1] || null;
  };
  const atLeast = (v, min) => {
    const [a, b] = [v, min].map((x) => x.split(".").map(Number));
    for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
    return true;
  };

  // 1. Tools, all checked before anything is written.
  if (!atLeast(process.versions.node, "22.0.0")) stop(`Node.js ${process.versions.node} is too old`, "install Node.js 22 or newer: https://nodejs.org (or your package manager), then install apm-flow again");
  ok(`Node.js ${process.versions.node}`);
  const git = version("git", ["--version"]);
  if (!git) stop("git is missing or does not run", "install git: https://git-scm.com/downloads (macOS: xcode-select --install)");
  ok(`git ${git}`);
  const gh = version("gh", ["--version"]);
  if (!gh) stop("the GitHub CLI (gh) is missing or does not run", "install it: https://cli.github.com (macOS: brew install gh)");
  if (!atLeast(gh, "2.48.0")) stop(`gh ${gh} is too old`, "update it to 2.48 or newer: https://cli.github.com (macOS: brew upgrade gh)");
  ok(`gh ${gh}`);
  const providers = wanted ? wanted.split(",").map((x) => x.trim()).filter(Boolean) : discoverableProviders().filter((c) => version(c, ["--version"]));
  if (!providers.length) stop("no agent CLI found", "install Claude Code (https://claude.com/claude-code), CodeBuddy Code (https://codebuddy.ai), Antigravity CLI (agy), Codex (https://github.com/openai/codex), OpenCode (https://opencode.ai) or Muse (https://dev.meta.ai); or name yours with --provider <name>");
  ok(`agent CLI: ${providers.join(", ")}`);

  // 2. GitHub sign-in.
  const login = spawnSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" });
  if (login.status !== 0) stop("gh is not signed in to GitHub", "run: gh auth login   (choose GitHub.com, HTTPS, and sign in with a browser)");
  const me = login.stdout.trim();
  ok(`signed in to GitHub as ${me}`);

  // 3. The repository: a clone of a GitHub repository this login can push to.
  let root;
  try {
    root = repoRoot();
  } catch {
    stop("this folder is not a git repository", "cd into your repository's folder (a clone of your GitHub repository), then run apm-flow setup there");
  }
  const slug = repoSlug(root);
  if (slug.startsWith("local/")) stop("this repository has no GitHub remote", "its origin must be a GitHub repository. Check with: git remote -v. To add one: git remote add origin https://github.com/<owner>/<repo>.git");
  const repo = spawnSync("gh", ["api", `repos/${slug}`, "--jq", ".permissions.push"], { encoding: "utf8" });
  if (repo.status !== 0) stop(`GitHub does not show ${slug} to ${me}`, `${(repo.stderr || "").trim().split("\n")[0]}\nCheck the remote (git remote -v), or sign in with the account that has access: gh auth login`);
  if (repo.stdout.trim() !== "true") stop(`${me} cannot push to ${slug}`, "ask an owner of the repository for write access, or sign in with another account: gh auth login");
  ok(`repository ${slug}`);

  // 4. Config and repository files.
  const freshExample = !fs.existsSync(path.join(root, EXAMPLE_PATH));
  if (dryRun) ok("config", freshExample ? `would run apm-flow init: writes ${EXAMPLE_PATH}, ${CONFIG_PATH}, issue forms and a PR template` : `${EXAMPLE_PATH} exists; would run apm-flow init for anything missing`);
  else {
    const r = self(["init"]);
    if (r.status !== 0) stop("apm-flow init failed", r.stderr || r.stdout);
    ok("config (apm-flow init)", r.stdout.replace(/^Next:.*$/m, ""));
  }
  // The headless agent CLI must be one this machine has: otherwise doctor fails on every run.
  if (!freshExample || !dryRun) {
    const config = loadConfig(root);
    if (!providers.includes(config.dispatch.provider)) {
      if (dryRun) ok("agent CLI for unattended work", `would set dispatch.provider: ${providers[0]} in ${CONFIG_PATH} (now ${config.dispatch.provider}, not installed)`);
      else {
        setPersonal(root, { "dispatch.provider": providers[0] });
        ok("agent CLI for unattended work", `set dispatch.provider: ${providers[0]} in ${CONFIG_PATH} (${config.dispatch.provider} is not installed)`);
      }
    }
  }

  // 5. Labels (a dry run cannot preview them before init wrote the label list).
  let keptLabels = [];
  if (!dryRun || !freshExample) {
    const syncArgs = ["labels", "sync", ...(pruneLabels ? ["--prune"] : []), ...(dryRun ? ["--dry-run"] : [])];
    const r = self(syncArgs);
    if (r.status !== 0) stop("apm-flow labels sync failed", r.stderr || r.stdout);
    // Labels the kit does not list are kept unless --prune-labels is given; one line for them instead of one each.
    const lines = r.stdout.split("\n");
    keptLabels = lines.filter((l) => /is not in the list/.test(l)).map((l) => l.match(/label "([^"]+)"/)?.[1]).filter(Boolean);
    const rest = lines.filter((l) => !/is not in the list/.test(l)).join("\n");
    ok(`labels (apm-flow ${syncArgs.join(" ")})`, `${rest}${keptLabels.length ? `\nkept ${keptLabels.length} unlisted label(s): ${keptLabels.join(", ")} (prune unused ones with: apm-flow labels sync --prune)` : ""}`);
  }

  // 6. Skills for each agent CLI.
  for (const name of providers) {
    if (dryRun) {
      ok(`skills for ${name}`, `would run apm-flow skills install --provider ${name}`);
      continue;
    }
    const r = self(["skills", "install", "--provider", name]);
    if (r.status !== 0) stop(`installing the skills for ${name} failed`, `${(r.stderr || r.stdout).trim()}\nIf it names folders that are not apm's, look at them; replace them only if they are old copies: apm-flow skills install --provider ${name} --force`);
    ok(`skills for ${name} (apm-flow skills install --provider ${name})`);
  }
  if (dryRun) return console.log("\nDry run: nothing was written. The checks and \"What is left\" come with the real run: apm-flow setup.");
  repos.tryRegisterRepo(root);

  // 7. Doctor.
  const results = runDoctor({ cwd: root });
  const bad = failures(results);
  const warns = results.filter((r) => !r.ok && r.level === "warn");
  if (bad.length) stop(`apm-flow doctor: ${bad.length} check(s) failed`, bad.map((r) => `${r.id}: ${r.detail}\nfix: ${r.fix}`).join("\n"));
  ok("apm-flow doctor: every required check passes", warns.map((r) => `warn ${r.id}: ${r.detail}`).join("\n"));

  // 8. What is left, in the order to do it.
  const config = loadConfig(root);
  const memory = path.join(root, config.verifierMemory);
  const changed = spawnSync("git", ["status", "--porcelain", "--", ".github", ".gitignore"], { cwd: root, encoding: "utf8" }).stdout.trim();
  const left = [`Restart your agent sessions (${providers.join(", ")}), so they load the skills just installed.`];
  if (freshExample || (fs.existsSync(memory) && fs.readFileSync(memory, "utf8") === MEMORY_TEMPLATE))
    left.push(`In a new agent session, in this folder, say: "Run the apm-setup skill." It confirms this repository's settings with you (maintainers, test and setup commands) and fills the verifier memory from your AGENTS.md.`);
  if (changed) left.push(`Commit the new and changed files (${changed.split("\n").map((l) => l.slice(3)).join(", ")}) on a branch and open a pull request; the apm-setup skill does this for you. Never commit ${CONFIG_PATH}: it is yours and git-ignored.`);
  if (keptLabels.length)
    left.push(`Optional: ${keptLabels.length} unlisted GitHub label(s) were kept (${keptLabels.join(", ")}). Remove unused ones with: apm-flow labels sync --prune (or rerun apm-flow setup --prune-labels).`);
  if (config.identity !== "app") left.push("Strongly recommended: give your agents their own GitHub identity (a GitHub App), so their work is told apart from yours. Run apm-flow identity guide and do its Next line, again after each step (about five minutes).");
  else if (warns.some((r) => r.id.startsWith("identity."))) left.push("Finish the bot identity: apm-flow identity guide, then do its Next line.");
  console.log(`\nWhat is left:\n${left.map((l, i) => `${i + 1}. ${l}`).join("\n")}`);
}

// Guided bot-identity setup (apm-setup step 9). Writes only this repository's key directory, the maintainer's
// active local profile and the provider's local session settings; everything on GitHub stays with the maintainer.
async function identityCommand(sub) {
  const root = repoRoot();
  const slug = repoSlug(root);
  const hasWorkflows = fs.existsSync(path.join(root, ".github", "workflows"));
  const opts = () => ({ name: option("--name", undefined) || ident.defaultAppName(slug), org: option("--org", null), hasWorkflows });
  if (sub === "prompt") return console.log(ident.browserPrompt(slug, opts()));
  if (sub === "guide") {
    const o = opts();
    const config = loadRepoConfig(root);
    const dir = ident.appDir(slug);
    const keys = ["client-id", "app.pem"].every((f) => fs.existsSync(path.join(dir, f)));
    const facts = keys ? await ident.appFacts(slug) : null;
    const first = (p) => (p || "").split(path.delimiter)[0] === WRAPPER_DIR;
    let claudePath = null;
    try {
      claudePath = JSON.parse(fs.readFileSync(path.join(root, ".claude", "settings.local.json"), "utf8")).env?.PATH;
    } catch (e) {
      ignore("no readable .claude/settings.local.json: no PATH override to check", e);
    }
    const ghFirst = first(process.env.PATH) || first(claudePath) || ident.shellHasWrapper();
    const done = (b) => (b ? "[x]" : "[ ]");
    const keyNote = !keys ? "" : facts.error === "keys" ? ` (keys saved, but ${facts.detail})` : !facts.app ? ` (keys saved, not checked: ${facts.detail})` : "";
    const perms = facts?.installation ? ident.missingPermissions(facts.installation.permissions, ident.requiredPermissions({ hasWorkflows })) : null;
    const gitViaGh = ident.gitUsesGh(root);
    const provider = config.dispatch?.provider || "claude";
    const next = ident.nextIdentityStep({ slug, keys, facts, perms, config, ghFirst, gitViaGh, provider });
    return console.log(
      [
        `Bot identity for ${slug}: agents write to GitHub as a GitHub App, so their issues, PRs and comments are told apart from yours and you approve their PRs with the Approve button. Recommended. It gives attribution, not isolation: agents can still reach your own gh login.`,
        "",
        `${done(keys && facts?.app)} 1. Create a GitHub App (or reuse one you have). This link fills in every field; check the name and click Create:`,
        `      ${ident.newAppUrl(slug, o)}`,
        `      Under "Repository permissions" it must show (set these by hand if you reuse an App or the link did not fill them):`,
        ...ident.permissionLines(ident.requiredPermissions({ hasWorkflows })).map((l) => `        - ${l}`),
        `      and ${ident.PERMISSIONS_REST}.`,
        `${done(keys && facts?.app)} 2. On the App's settings page, copy its "Client ID" (private Apps cannot be looked up by slug alone), click "Generate a private key" under "Private keys" (a .pem download), then run the line below. The slug is the last part of the App's public link, github.com/apps/<slug>.${keyNote}`,
        `      apm-flow identity keys --slug <the App's slug> --client-id <Client ID>`,
        `${done(facts?.installed)} 3. Install the App on ${slug} only (before or after step 2)${facts?.installUrl ? `: ${facts.installUrl}` : " (\"Install App\" on the App's page)"}.`,
        `${done(perms && !perms.length)} 4. The installation has accepted those permissions${perms?.length ? ` (missing: ${ident.permissionLines(Object.fromEntries(perms.map((m) => [m.name, m.want]))).join(", ")}; when you change an App's permissions later, its owner accepts them on the installation's page)` : ""}.`,
        `${done(config.identity === "app")} 5. identity: app and appSlug in your active local profile (automatic: step 2 sets them).`,
        `${done(ghFirst)} 6. Agent sessions run the gh wrapper first: apm-flow identity session --shell (all providers) or --provider claude.`,
        `${done(gitViaGh)} 7. git pushes with gh's credentials: gh auth setup-git.`,
        "",
        `Next: ${next}`,
        "",
        "Run apm-flow identity guide again after each step. An agent that can use your browser can do steps 1 to 4 for you: apm-flow identity prompt.",
      ].join("\n"),
    );
  }
  if (sub === "keys") {
    const appSlug = option("--slug", null);
    if (!appSlug || !/^[a-z0-9][a-z0-9-]*$/i.test(appSlug)) fail("identity keys --slug <app slug> [--client-id <id>] [--pem <file>]");
    // Both are found from the slug when not given: the Client ID is public (GET /apps/<slug>), and GitHub names the
    // downloaded key <slug>.<date>.private-key.pem.
    let clientId = option("--client-id", null);
    let pem = option("--pem", null);
    const saved = ident.appDir(slug);
    if (!pem) pem = ident.findDownloadedKey(appSlug);
    // Reuse already-saved keys for the same App (including private Apps, where GET /apps/<slug> returns 404).
    if (!pem && fs.existsSync(path.join(saved, "app.pem")) && fs.existsSync(path.join(saved, "client-id"))) {
      const facts = await ident.appFacts(slug);
      if (facts.error === "keys") fail(`${facts.detail}. Generate a new private key on github.com/settings/apps/${appSlug}, then run this again.`);
      if (facts.app && facts.app.slug !== appSlug) fail(`the saved key belongs to App ${facts.app.slug}, not ${appSlug}; generate a key for ${appSlug}, then run this again`);
      setPersonal(root, { identity: "app", appSlug });
      return console.log(`using the key already saved in ${saved}; your active local profile now has identity: app, appSlug: ${appSlug}`);
    }
    if (!clientId) {
      try {
        clientId = execFileSync("gh", ["api", `apps/${appSlug}`, "--jq", ".client_id"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
      } catch (e) {
        ignore("a private App returns 404 for its Client ID: the failure below tells the user to pass --client-id", e);
      }
      if (!clientId) fail(`could not look up Client ID for App ${appSlug} via GET /apps/${appSlug} (GitHub returns 404 for private Apps, which is the default from \`apm-flow identity guide\`). Copy the "Client ID" from the App's settings page (github.com/settings/apps/${appSlug}, or under your organization's Developer settings) and run again with --client-id <Client ID>.`);
    }
    if (pem) console.log(`using ${pem}`);
    else fail(`no ${appSlug}.*.private-key.pem in ${ident.downloadsDir()}. Generate a private key on the App's settings page (github.com/settings/apps/${appSlug}, "Private keys"), or pass --pem <file>.`);
    let key;
    try {
      key = fs.readFileSync(pem, "utf8");
    } catch (e) {
      fail(`cannot read ${pem}: ${e.code || e.message}`);
    }
    if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(key)) fail(`${pem} is not a private key (.pem)`);
    // Check the new key in a scratch directory first, so a wrong key or slug never replaces keys that work.
    const dir = ident.appDir(slug);
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    const scratch = fs.mkdtempSync(`${dir}.new-`);
    fs.writeFileSync(path.join(scratch, "client-id"), `${clientId.trim()}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(scratch, "app.pem"), key, { mode: 0o600 });
    const facts = await ident.appFacts(slug, { dir: scratch });
    const reject = (msg) => {
      fs.rmSync(scratch, { recursive: true, force: true });
      fail(`${msg}; nothing was saved`);
    };
    if (facts.error === "keys") reject(facts.detail);
    if (facts.app && facts.app.slug !== appSlug) reject(`these keys belong to App ${facts.app.slug}, not ${appSlug}`);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(scratch, dir);
    fs.chmodSync(dir, 0o700);
    setPersonal(root, { identity: "app", appSlug });
    console.log(`saved the App's key in ${dir} (mode 600); your active local profile now has identity: app, appSlug: ${appSlug}`);
    console.log(`delete the downloaded key: rm ${JSON.stringify(pem)}`);
    if (facts.error) console.log(`could not check the key with GitHub (${facts.detail}); run apm-flow doctor later`);
    else if (facts.installed === false) console.log(`next: install the App on ${slug}: ${facts.installUrl}`);
    return;
  }
  if (sub === "session") {
    const provider = option("--provider", null);
    const useShell = flag("--shell");
    const profile = option("--profile", null);
    if (!provider && !useShell && !profile) fail("identity session --shell [--profile <file>] | --provider <claude|agy|codex|…>");
    if (useShell || profile || (provider && provider !== "claude")) {
      const targets = profile ? [profile] : ident.defaultShellProfiles();
      for (const f of targets) {
        const { changed } = ident.upsertShellWrapper(f, WRAPPER_DIR);
        console.log(`${changed ? "updated" : "already set"} ${f} (${WRAPPER_DIR})`);
      }
      if (!profile) {
        const paseoCfg = ident.updatePaseoConfigWrapper(undefined, WRAPPER_DIR);
        if (paseoCfg.updated.length) console.log(`updated ${paseoCfg.file} (agents.providers.${paseoCfg.updated.join(", ")}.env.PATH)`);
      }
      console.log("The wrapper activates only inside agent sessions (claude, agy, codex, Paseo, APM_ROLE) on `identity: app` repos; your own human shell is unaffected. Restart agent sessions (and Paseo daemon if used) to pick it up.");
      if (!provider || provider !== "claude") return;
    }
    if (provider === "claude") {
      const file = path.join(root, ".claude", "settings.local.json");
      if (isTracked(root, ".claude/settings.local.json")) fail(".claude/settings.local.json is committed in this repository; a local PATH does not belong there. Run apm-flow identity session --shell instead.");
      let settings = {};
      if (fs.existsSync(file)) {
        try {
          settings = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch (e) {
          fail(`${file} is not valid JSON (${e.message}); fix it, then run this again`);
        }
      }
      // Claude Code does not expand variables in env, so without an env.PATH already there this is a copy of the
      // current PATH: rerun after changing it. Strip any stale */workflow/identity/bin entries before prepending.
      const snapshot = !settings.env?.PATH;
      const rest = (settings.env?.PATH || process.env.PATH || "").split(path.delimiter).filter((d) => d && d !== WRAPPER_DIR && !ident.isWrapperDir(d));
      settings.env = { ...(settings.env || {}), PATH: [WRAPPER_DIR, ...rest].join(path.delimiter) };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`);
      ensureIgnored(root, ".claude/settings.local.json");
      console.log(`Claude Code sessions in this repository now find the gh wrapper first (${file}, env.PATH). Start new sessions to use it.`);
      if (snapshot) console.log("env.PATH is a copy of your current PATH (Claude Code does not expand $PATH there): run this again after you change PATH.");
      return;
    }
  }
  if (sub === "run") {
    const cmd = positional(2);
    if (!cmd.length) fail("identity run -- <command...>");
    const rest = (process.env.PATH || "").split(path.delimiter).filter((d) => d && d !== WRAPPER_DIR && !ident.isWrapperDir(d));
    const r = spawnSync(cmd[0], cmd.slice(1), {
      stdio: "inherit",
      env: { ...process.env, PATH: [WRAPPER_DIR, ...rest].join(path.delimiter), APM_IDENTITY: "app" },
    });
    if (r.error) fail(`${cmd[0]}: ${r.error.message}`);
    process.exit(r.status ?? 1);
  }
  fail("identity guide|prompt|keys|session|run|path|token");
}

// Sets keys ("a.b" for nested ones) in the maintainer's active local profile (shared by every worktree of the
// repository), keeping comments and the rest.
function setPersonal(root, values) {
  const profile = activeProfile(root);
  if (!profile) fail(NO_PROFILE);
  const store = configStore(root);
  for (const [k, v] of Object.entries(values)) store.editProfile(profile, k, v, { by: actor({ env: process.env }) });
}

const readStdin = () => fs.readFileSync(0, "utf8");

// report parse and report template. Parsing only reads: the engine collects every worker's report, records it on the
// run and publishes it (workflow/spec/engine.md, "Delivery"). Exit 0 valid, 1 invalid.
function reportCommand(sub) {
  const pr = option("--pr");
  const issue = option("--issue");
  const target = pr || issue;
  if (target && !/^\d+$/.test(target)) fail("--pr and --issue take a number");
  if (sub === "template") {
    try {
      return console.log(envelope.reportTemplate(option("--role"), option("--status"), { issue: issue ? Number(issue) : null, pr: pr ? Number(pr) : null, head: option("--head") ?? null }));
    } catch (e) {
      fail(`report template --role <role> --status <status> [--issue <n>] [--pr <n>] [--head <sha>]: ${e.message}`);
    }
  }
  const json = flag("--json");
  const role = option("--role") ?? null;
  const since = option("--since") ?? null;
  if (since != null && Number.isNaN(Date.parse(since))) fail("--since takes an ISO time such as 2026-01-31T12:00:00Z");
  const run = option("--run") ?? null;
  if (run != null && !envelope.RUN_ID.test(run)) fail("--run takes a run id: 1-64 letters, digits, . : _ -");
  let text;
  if (target) {
    const { config, gh } = ctx();
    let items = gh.issueItems(Number(target));
    // An issue's report may be on its agent PR.
    if (issue) {
      const prs = gh.json("pr", "list", "--head", `${config.branchPrefix}${issue}`, "--state", "all", "--json", "number") || [];
      for (const p of prs) items = items.concat(gh.issueItems(p.number));
    }
    text = envelope.selectReport(items, config, { role, since, run });
  } else text = readStdin();
  const { report: r, errors } = envelope.extractReport(text, { lenient: true });
  if (!r) {
    console.log(`invalid report · ${errors.join("; ")}`);
    return process.exit(1);
  }
  console.log(json ? JSON.stringify({ ...r, action: envelope.routeOf(r).action }) : envelope.formatLine(r));
}

async function main() {
  if (CLI_COMMANDS.includes(argv[0]) && !["help", "version"].includes(argv[0])) checkArgs(argv[0], argv.slice(1));
  const [cmd, sub, ...rest] = argv;
  switch (cmd) {
    case undefined:
    case "help":
    case "--help":
    case "-h":
      return console.log(HELP);
    case "version":
    case "--version":
      return console.log(skills.VERSION);

    case "setup":
      return setupCommand();

    case "init": {
      const root = repoRoot();
      const force = flag("--force");
      const example = path.join(root, EXAMPLE_PATH);
      const personal = path.join(root, CONFIG_PATH);
      // Stack proposals are opt-in: each of these modes does only its own job and returns.
      const propose = flag("--propose");
      const json = flag("--json");
      const wantChecks = flag("--checks");
      const wantCi = flag("--ci");
      if (propose || wantChecks || wantCi) {
        const p = proposeBaseline(root);
        if (propose) return console.log(json ? JSON.stringify(p, null, 2) : formatProposal(p));
        if (!p.stacks.length) return console.log(formatProposal(p));
        if (wantChecks) {
          if (!fs.existsSync(example)) fail(`${EXAMPLE_PATH} is missing. Run apm-flow init first.`);
          const doc = YAML.parseDocument(fs.readFileSync(example, "utf8"));
          const have = doc.toJS()?.checks;
          if (have && typeof have === "object" && Object.keys(have).length) console.log(`${EXAMPLE_PATH} already has checks, kept: ${Object.keys(have).join(", ")}`);
          else if (!Object.keys(p.checks).length) console.log("No checks to propose.");
          else {
            doc.set("checks", doc.createNode(p.checks));
            fs.writeFileSync(example, doc.toString());
            console.log(`wrote checks to ${EXAMPLE_PATH}: ${Object.keys(p.checks).join(", ")} (commit it by PR)`);
          }
        }
        if (wantCi) {
          const ciFile = path.join(root, p.ci.path);
          if (fs.existsSync(ciFile) && !force) console.log(`${p.ci.path} exists, kept (use --force to replace)`);
          else {
            fs.mkdirSync(path.dirname(ciFile), { recursive: true });
            fs.writeFileSync(ciFile, p.ci.text);
            console.log(`wrote ${p.ci.path} (commit it by PR)`);
          }
        }
        return;
      }
      let maintainer = option("--maintainer");
      // Before the split a repository committed .github/apm.yml itself; it keeps working until it is moved.
      const legacy = !fs.existsSync(example) && isTracked(root, CONFIG_PATH);
      if (legacy) console.log(`${CONFIG_PATH} is committed. Share it as the example with \`git mv ${CONFIG_PATH} ${EXAMPLE_PATH}\` in a PR, then run init again for your own file.`);
      else if (fs.existsSync(example) && !force) console.log(`${EXAMPLE_PATH} exists, kept (use --force to replace)`);
      else {
        if (!maintainer) {
          try {
            maintainer = execFileSync("gh", ["api", "user", "--jq", ".login"], { encoding: "utf8" }).trim();
          } catch {
            fail("Could not read your GitHub login. Pass --maintainer <login>.");
          }
        }
        fs.mkdirSync(path.dirname(example), { recursive: true });
        const tpl = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
        fs.writeFileSync(example, tpl.replace("maintainers: [octocat]", `maintainers: [${maintainer}]`));
        console.log(`wrote ${EXAMPLE_PATH} (shared: commit it)`);
      }
      if (!legacy && !activeProfile(root)) {
        // Your own run policy: a local profile outside the checkout, never replaced, not even with --force. A v1
        // .github/apm.yml is imported by apm-flow migrate instead.
        if (fs.existsSync(personal)) console.log(`${CONFIG_PATH} found: import it into your local profile with apm-flow migrate (dry run first, then --apply)`);
        else {
          const store = configStore(root);
          if (!store.hasProfile("default")) store.writeProfileText("default", fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.personal.yml"), "utf8"), { by: actor({ env: process.env }), event: "profile.new" });
          store.use("default", actor({ env: process.env }));
          console.log(`wrote local profile default (${store.profileFile("default")}) and made it active (yours: outside the checkout)`);
        }
      }
      const gh = path.join(KIT_ROOT, "templates", "github");
      for (const rel of walk(gh)) {
        const to = path.join(root, ".github", rel);
        if (fs.existsSync(to) && !force) continue;
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(path.join(gh, rel), to);
        console.log(`wrote .github/${rel}`);
      }
      const detected = proposeBaseline(root).stacks;
      if (detected.length) console.log(`detected ${detected.map((s) => s.stack).join(", ")}: \`apm-flow init --propose\` shows proposed checks, a CI workflow and lint presets (nothing is written unless you choose)`);
      let memoryRel;
      try {
        memoryRel = loadConfig(root).verifierMemory;
      } catch (e) {
        if (e.code !== "NO_PROFILE") throw e;
        return console.log("Next: apm-flow migrate, then apm-flow init again for anything still missing.");
      }
      const memory = path.join(root, memoryRel);
      if (!fs.existsSync(memory)) {
        fs.mkdirSync(path.dirname(memory), { recursive: true });
        fs.writeFileSync(memory, MEMORY_TEMPLATE);
        console.log(`wrote ${memoryRel} (empty; the apm-setup skill fills it in)`);
      }
      // Local to this checkout: lessons are collected without a PR. A repository that already tracks it keeps that.
      if (!isTracked(root, memoryRel) && ensureIgnored(root, memoryRel)) console.log(`added ${memoryRel} to .gitignore (local verifier memory)`);
      // The engine reads worker reports from <worktree>/.apm/outbox/<run>/; never committed.
      if (ensureIgnored(root, ".apm/")) console.log("added /.apm/ to .gitignore (worker outbox)");
      repos.tryRegisterRepo(root);
      return console.log("Next: review the files, then `apm-flow labels sync` and `apm-flow skills install --provider <name>`.");
    }

    case "config": {
      if (["get", "explain", "check", "schema"].includes(sub)) {
        const { store, primary, root } = v2ctx();
        const json = flag("--json");
        if (sub === "schema") return emit(cmd, () => v2.configSchema());
        if (sub === "check") {
          const loadErrors = [];
          try {
            loadConfig(root);
          } catch (e) {
            loadErrors.push(e.message);
          }
          return emit(cmd, () => v2.configCheck(store, { json, primary, loadErrors }));
        }
        return emit(cmd, () => (sub === "get" ? v2.configGet : v2.configExplain)(store, argv[2], { json, primary }));
      }
      if (sub && !sub.startsWith("-")) fail(usage(cmd));
      if (flag("--sources")) {
        const { store, primary } = v2ctx();
        return emit(cmd, () => v2.configSources(store, { json: flag("--json"), primary }));
      }
      const config = loadRepoConfig();
      const { root, files, ...effective } = config;
      const rel = (f) => (f ? path.relative(root, f) || f : "none");
      if (flag("--json")) return console.log(JSON.stringify({ files, profile: config.v2.profile, revision: config.v2.revision, config: effective }, null, 2));
      for (const w of config.v2.warnings) console.error(`warning: ${w}`);
      return console.log(`# example:  ${rel(files.example)}\n# profile:  ${config.v2.profile.name} (${files.profile}), revision ${config.v2.revision}\n${YAML.stringify(effective)}`);
    }

    case "repos": {
      const json = flag("--json");
      const scanDirs = options("--scan");
      const argsLeft = positional(1);
      const action = argsLeft[0] || "list";
      if (action !== "list" || argsLeft.length > 1) fail("repos [list] [--json] [--scan <dir>]...");
      const result = repos.discoverRepos({ scanDirs });
      return console.log(json ? JSON.stringify(result, null, 2) : repos.formatRepos(result));
    }

    case "mcp": {
      const json = flag("--json");
      const providers = options("--provider");
      const repo = option("--repo", null);
      const scanDirs = options("--scan");
      const noProbe = flag("--no-probe");
      const argsLeft = positional(1);
      const action = argsLeft[0] || "list";
      if (action !== "list" || argsLeft.length > 1) {
        fail("mcp list [--json] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe]");
      }
      const result = mcp.inventoryMcpServers({
        providers: providers.length ? providers : undefined,
        repo,
        scanDirs,
        probe: !noProbe,
      });
      return console.log(json ? JSON.stringify(result, null, 2) : mcp.formatMcpInventory(result));
    }

    case "permissions": {
      if (sub === "policy") {
        // The compiled policy of one role, or every role, for a provider (default: the dispatch provider).
        const root = repoRoot();
        const config = loadConfig(root);
        const provider = parseTarget(option("--provider", config.dispatch.provider)).provider;
        const json = flag("--json");
        const cwd = path.resolve(option("--cwd", root));
        const vars = { ...agy.placeholderValues(config, cwd) };
        const role = positional(2)[0];
        if (role && !policy.POLICY_ROLES.includes(role)) fail(`role is one of ${policy.POLICY_ROLES.join(", ")}`);
        const out = (role ? [role] : policy.POLICY_ROLES).map((r) => policy.compile(config, r, provider, vars));
        if (json) return console.log(JSON.stringify(role ? out[0] : out, null, 2));
        for (const c of out) {
          console.log(`${c.role}: policy ${c.policy} (${c.caps.join(", ")}) on ${provider}, mode ${c.mode}${c.problems.length ? `\n  problems: ${c.problems.join("; ")}` : ""}`);
          if (role) console.log(c.args ? `  args: ${c.args.join(" ")}` : JSON.stringify(c.settings, null, 2));
        }
        return process.exit(out.some((c) => c.problems.length) ? 1 : 0);
      }
      if (sub === "explain" || sub === "replay") {
        // What the broker does with a request, and with the requests it saw before (design 7.5).
        const root = repoRoot();
        const config = loadConfig(root);
        const store = configStore(root);
        const dir = stateDir(primaryRoot(root));
        if (sub === "replay") {
          const since = option("--since", null);
          const r = permExplain.replay({ config, grants: store.grants(), dir, since, cwd: path.resolve(option("--cwd", root)) });
          if (flag("--json")) return console.log(JSON.stringify({ ...r, allowed: [...r.allowed], denied: [...r.denied], granted: [...r.granted] }, null, 2));
          return console.log(permExplain.formatReplay(r, { profile: store.active() ?? "default", since }));
        }
        const [role, command] = positional(2);
        const tool = option("--tool", null);
        if (!role || !policy.POLICY_ROLES.includes(role) || (command == null) === (tool == null)) fail(`permissions explain <role> '<command>' | <role> --tool <name> [--input <json>] [--provider <name>] [--cwd <dir>] [--json]  (roles: ${policy.POLICY_ROLES.join(", ")})`);
        let input = {};
        try {
          input = JSON.parse(option("--input", "{}"));
        } catch {
          fail("--input must be JSON");
        }
        const e = permExplain.explain({ config, grants: store.grants(), role, provider: parseTarget(option("--provider", config.dispatch.provider)).provider, command, tool, input, cwd: path.resolve(option("--cwd", root)), state: dir });
        return console.log(flag("--json") ? JSON.stringify(e, null, 2) : permExplain.formatExplain(e));
      }
      if (["ls", "list", "grant", "revoke"].includes(sub)) {
        const { store, root } = v2ctx();
        if (sub === "ls" || sub === "list") return emit(cmd, () => v2.grantsList(store, { json: flag("--json") }));
        const by = byLogin(root);
        if (sub === "revoke") return emit(cmd, () => v2.grantRevoke(store, argv[2], { by }));
        return emit(cmd, () => v2.grantAdd(store, { role: option("--role"), pattern: option("--pattern"), reason: option("--reason"), provider: option("--provider"), by, for: option("--for"), until: option("--until") }));
      }
      const example = sub === "init" && flag("--example");
      const args = sub === "init" ? argv.slice(2) : rest;
      const [provider, separator, ...nativeArgs] = args;
      if (sub === "run" && provider === "agy") fail("Use apm-flow agy-settings --role <role> for AGY.");
      if (!PERMISSION_PROVIDERS.includes(provider) || !["init", "path", "run"].includes(sub) ||
          (sub === "run" ? separator !== "--" || !nativeArgs.length : args.length !== 1)) fail(usage(cmd));
      const root = repoRoot(sub === "run" ? permissionRunCwd(provider, nativeArgs) : undefined);
      if (sub === "init") return console.log(initPermissions(root, provider, { example }));
      if (sub === "path") return console.log(permissionLocation(root, provider).file);
      const command = [provider, ...nativeArgs];
      const profile = supportsLocalPermissions(command, provider) ? readPermissions(root, provider) : null;
      const [exe, ...launchArgs] = applyLocalPermissions(command, provider, profile);
      const result = spawnSync(exe, launchArgs, { stdio: "inherit" });
      if (result.error) throw result.error;
      process.exitCode = result.status ?? (128 + (os.constants.signals[result.signal] ?? 0));
      return;
    }

    case "profile": {
      const { store, primary, root } = v2ctx();
      const json = flag("--json");
      const force = flag("--force");
      const from = option("--from");
      const by = byLogin(root);
      const [a, b, c] = argv.slice(2);
      return emit(cmd, () => {
        switch (sub) {
          case "ls":
          case "list":
            return v2.profileList(store, { json });
          case "show":
            return v2.profileShow(store, a, { json, primary });
          case "use":
            return v2.profileUse(store, a, { by });
          case "new":
            return v2.profileNew(store, a, { from, force, by });
          case "set":
            return v2.profileSet(store, a, b, c, { by });
          case "unset":
            return v2.profileUnset(store, a, b, { by });
          case "edit":
            return v2.profileEdit(store, a, option("--changes"), { by });
          case "diff":
            return v2.profileDiff(store, a, b, { json, primary });
          case "save":
            return v2.profileSave(store, a, { force, by, primary });
          case "export":
            return v2.profileExport(store, a, { primary });
          default:
            throw Object.assign(new Error("ls|show|use|new|set|unset|edit|diff|save|export"), { usage: true });
        }
      });
    }

    case "override": {
      const { store, root } = v2ctx();
      const json = flag("--json");
      const opts = { ...timing(), reason: option("--reason"), by: byLogin(root) };
      if (sub === "ls" || sub === "list") return emit(cmd, () => v2.runtimeList(store, { json, kind: "override" }));
      if (sub === "rm") return emit(cmd, () => v2.runtimeRemove(store, argv[2], { kind: "override", by: opts.by }));
      const [key, value] = sub === "add" ? argv.slice(2) : argv.slice(1);
      return emit(cmd, () => v2.overrideAdd(store, key, value, opts));
    }

    case "pause":
    case "resume": {
      const { store, root } = v2ctx();
      if (sub && !sub.startsWith("-")) fail(usage(cmd));
      const provider = option("--provider");
      const by = byLogin(root);
      if (cmd === "resume") {
        const all = flag("--all");
        const restartStopped = flag("--restart-stopped");
        const dropStopped = flag("--drop-stopped");
        const dropRaw = option("--drop", "");
        if (restartStopped && dropStopped) fail("--restart-stopped and --drop-stopped cannot both be set");
        if (provider && (restartStopped || dropStopped || dropRaw)) fail("--restart-stopped, --drop-stopped and --drop cannot be combined with --provider");
        const drop = dropRaw ? dropRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
        const matches = (e) => e.kind === "pause" && (all || (e.provider || null) === (provider || null));
        const stopped = store.runtime({ kind: "pause" }).filter((e) => !e.provider && matches(e)).flatMap((e) => (Array.isArray(e.stopped) ? e.stopped : []));
        let requeued = null;
        if (stopped.length) {
          const dir = stateDir(root);
          requeued = requeueStoppedRuns(dir, stopped, { by, drop: dropStopped ? stopped.map((s) => s.run) : drop });
        }
        let res;
        try {
          res = v2.resume(store, { provider, all, by });
        } catch (e) {
          if (e.usage) fail(`apm-flow ${cmd}: ${e.message}\n${usage(cmd)}`);
          console.error(e.message);
          process.exit(1);
        }
        if (requeued) {
          const { queued, dropped } = requeued;
          const parts = [res.out];
          if (queued.length) parts.push(`requeued ${queued.length} stopped ${queued.length === 1 ? "run" : "runs"} as continuation: ${queued.map((j) => `${j.role} ${j.pr ? `PR #${j.pr}` : `#${j.issue}`} (from ${j.cause})`).join(", ")}`);
          if (dropped.length) parts.push(`dropped ${dropped.length} stopped ${dropped.length === 1 ? "run" : "runs"}`);
          console.log(parts.join("\n"));
          return;
        }
        console.log(res.out);
        return;
      }
      const now = flag("--now");
      const noNew = flag("--no-new");
      const autoResumeOnQuota = flag("--no-auto-resume") ? false : true;
      const dir = stateDir(root);
      const quotaTargets = [];
      if (autoResumeOnQuota) {
        const usage = readUsage(dir);
        for (const t of profileProviders(ctx().config)) {
          const s = quotaSettingsFor(ctx().config, t);
          if (s.enabled && quotaCheck(ctx().config, usage, t, s.pausePercent, Date.now()).over) quotaTargets.push(t);
        }
        const rejections = readJson(path.join(dir, "quota-rejections.json"), {});
        for (const [k, v] of Object.entries(rejections)) if (v?.retryAt > Date.now()) quotaTargets.push(k);
        for (const r of listEngineRuns(dir).filter((x) => x.state === "suspended" && x.suspension?.pool)) quotaTargets.push(r.suspension.pool);
        for (const e of store.runtime({ kind: "pause" }).filter((x) => x.by === "engine" && String(x.reason || "").startsWith("quota:") && x.provider)) quotaTargets.push(e.provider);
      }
      const scopedTargets = provider ? quotaTargets.filter((t) => t === provider || t.startsWith(`${provider}:`)) : quotaTargets;
      let res;
      try {
        res = v2.pause(store, { provider, ...timing(), reason: option("--reason"), by, now, noNew, autoResumeOnQuota, quotaTargets: scopedTargets, quotaArmed: scopedTargets.length > 0 });
      } catch (e) {
        if (e.usage) fail(`apm-flow ${cmd}: ${e.message}\n${usage(cmd)}`);
        console.error(e.message);
        process.exit(1);
      }
      if (!now) {
        console.log(res.out);
        return;
      }
      const live = listEngineRuns(dir).filter((r) => ACTIVE_STATES.includes(r.state));
      let paseo = null;
      if (live.some((r) => r.backend?.kind === "paseo" && r.backend.agentId)) {
        try {
          paseo = await connectEngine();
        } catch (e) {
          ignore("no Paseo daemon reachable: the pause is recorded without touching live agents", e);
        }
      }
      const backend = paseo ? paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) : null;
      try {
        const { stopped, deferred } = await stopRunsForHardOff(
          { dir, now: () => Date.now() },
          res.entry,
          { backendFor: (r) => (r.backend?.kind === "paseo" ? backend : null), store, deferUnreachablePaseo: true },
        );
        const lines = [res.out];
        if (stopped.length) lines.push(`stopped ${stopped.length} live ${stopped.length === 1 ? "run" : "runs"}: ${stopped.map((s) => `${s.run} (${s.role} ${s.pr ? `PR #${s.pr}` : `#${s.issue}`})`).join(", ")}`);
        if (deferred.length) lines.push(`${deferred.length} live Paseo ${deferred.length === 1 ? "run" : "runs"} will be stopped on the next engine tick (Paseo daemon unreachable from CLI)`);
        console.log(lines.join("\n"));
      } finally {
        await paseo?.close();
      }
      return;
    }

    case "defer":
    case "undefer": {
      const { store, root } = v2ctx();
      const opts = { ...timing(), reason: option("--reason"), by: byLogin(root) };
      return emit(cmd, () => (cmd === "defer" ? v2.defer(store, argv[1], opts) : v2.undefer(store, argv[1], opts)));
    }

    case "rules": {
      const { store, root } = v2ctx();
      const json = flag("--json");
      const opts = { ...timing(), scope: option("--scope"), reason: option("--reason"), by: byLogin(root) };
      if (sub === "ls" || sub === "list") return emit(cmd, () => v2.runtimeList(store, { json, kind: "rule" }));
      if (sub === "rm" || sub === "done") return emit(cmd, () => v2.runtimeRemove(store, argv[2], { kind: "rule", by: opts.by }));
      if (sub === "add") return emit(cmd, () => v2.ruleAdd(store, positional(2).join(" "), opts));
      return fail(usage(cmd));
    }

    case "runtime": {
      const { store, root } = v2ctx();
      if (sub === "prune") return emit(cmd, () => ({ out: `${store.pruneRuntime().length} expired entr(ies) and ${store.pruneGrants().length} expired grant(s) dropped` }));
      if (sub === "rm") return emit(cmd, () => v2.runtimeRemove(store, argv[2], { by: byLogin(root) }));
      if (sub === "allow") return emit(cmd, () => v2.unattendedAllow(store, { ...timing(), run: option("--run"), role: option("--role"), reason: option("--reason"), by: byLogin(root) }));
      if (sub === "extend") return emit(cmd, () => v2.runtimeExtend(store, argv[2], { ...timing(), by: byLogin(root) }));
      if (sub && sub !== "ls" && sub !== "list" && !sub.startsWith("-")) fail(usage(cmd));
      const json = flag("--json");
      const all = flag("--all");
      return emit(cmd, () => v2.runtimeList(store, { json, all }));
    }

    case "migrate": {
      const { store, root, primary } = v2ctx();
      const apply = flag("--apply");
      const force = flag("--force");
      const json = flag("--json");
      const name = option("--name", "default");
      const by = byLogin(root);
      return emit(cmd, () => v2.migrate(store, { apply, force, json, name, by, primary, stateDir: stateDir(primary || root) }));
    }

    case "model": {
      // The model to start an agent with: by an issue's labels (an implementer, including revise runs), or by role
      // (verifier, reviewer, planner, setup). Printed as a model id; "" means the provider's or agent's own default.
      const config = loadRepoConfig();
      const json = flag("--json");
      const effortOver = option("--effort", "");
      if (effortOver && !EFFORT_LEVELS.includes(effortOver)) fail(`--effort must be one of: ${EFFORT_LEVELS.join(", ")}`);
      const provOpt = option("--provider", null);
      const argsLeft = positional(1);
      const what = argsLeft[0] || "";
      const usage = `model [<issue> | ${MODEL_ROLES.join(" | ")}] [--provider <name>] [--effort <level>] [--json]`;
      if (argsLeft.length > 1 || (what && !/^\d+$/.test(what) && !MODEL_ROLES.includes(what))) fail(usage);
      const roleHint = /^\d+$/.test(what) ? "implementer" : MODEL_ROLES.includes(what) ? what : "implementer";
      const name = provOpt || roleProviders(config, roleHint)[0];
      let p;
      try {
        p = resolveProvider(config, name);
      } catch (e) {
        fail(e.message);
      }
      if (!what) {
        const fmtModel = (v) => (Array.isArray(v) ? v.map((x) => resolveTier(x, p.tiers)).join(" | ") : resolveTier(v, p.tiers) || "default");
        const rows = [
          `provider ${p.target || name}`,
          `permissionMode: ${config.dispatch.permissionMode}`,
          `tiers: ${Object.entries(p.tiers).map(([t, m]) => `${t}=${m}`).join(", ") || "none"}`,
          `labels: ${Object.entries(p.models).map(([l, v]) => `${l}=${l === "default" && typeof v === "string" && v !== "default" && p.models[v] !== undefined ? `${v} (${fmtModel(p.models[v])})` : fmtModel(v)}`).join(", ") || "none"}`,
          `roles: ${MODEL_ROLES.map((r) => `${r}=${modelListForRole(p, r).join(" | ") || "default"}`).join(", ")}`,
          `efforts: ${Object.entries(p.efforts || {}).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
          `roleProviders: ${DISPATCH_ROLES.map((r) => `${r}=${roleProviders(config, r).join(">")}`).join(", ")}`,
        ];
        return console.log(
          json
            ? JSON.stringify(
                {
                  provider: p.target || name,
                  pool: p.pool || null,
                  permissionMode: config.dispatch.permissionMode,
                  tiers: p.tiers,
                  models: p.models,
                  roles: Object.fromEntries(MODEL_ROLES.map((r) => [r, modelListForRole(p, r)])),
                  efforts: p.efforts || {},
                  roleProviders: Object.fromEntries(DISPATCH_ROLES.map((r) => [r, roleProviders(config, r)])),
                },
                null,
                2,
              )
            : rows.join("\n"),
        );
      }
      let model;
      let models;
      let effort;
      let size = null;
      if (/^\d+$/.test(what)) {
        const { gh } = ctx();
        let issue;
        try {
          issue = gh.json("api", `repos/{owner}/{repo}/issues/${what}`);
        } catch {
          console.error(`issue #${what} not found, or GitHub could not be read (gh auth status)`);
          process.exit(1);
        }
        if (issue?.pull_request) fail(`#${what} is a pull request; give its issue's number`);
        const choice = modelChoice(issue || {}, p, config.labels, effortOver);
        ({ models, model, effort } = choice);
        size = { sizeFrom: choice.sizeFrom, label: choice.label, entry: choice.entry, note: describeSize(choice) };
      } else if (MODEL_ROLES.includes(what)) {
        models = modelListForRole(p, what);
        model = models[0] || "";
        effort = effortForRole(p, what, effortOver);
      } else fail(usage);
      if (json) return console.log(JSON.stringify({ provider: p.target || name, pool: p.pool || null, for: what, model, models, effort, permissionMode: config.dispatch.permissionMode, ...(size || {}) }));
      return console.log(model || "(default)");
    }
    case "doctor": {
      try {
        repos.tryRegisterRepo(repoRoot());
      } catch (e) {
        ignore("not inside a repository: doctor runs without registering one", e);
      }
      const results = runDoctor({ offline: flag("--offline") });
      console.log(argv.includes("--json") ? JSON.stringify({ ok: !failures(results).length, version: skills.VERSION, checks: results }, null, 2) : formatDoctor(results));
      return process.exit(failures(results).length ? 1 : 0);
    }

    case "skills": {
      const provider = option("--provider");
      const scope = option("--scope", "user");
      const force = flag("--force");
      if (!["user", "project"].includes(scope)) fail("--scope is user or project");
      let config, root;
      try {
        root = repoRoot();
        config = loadRepoConfig(root);
      } catch {
        // Installing at user scope works outside a configured repository.
        if (scope === "project") throw new Error(`Project scope needs ${CONFIG_PATH}; run apm-flow init first.`);
        config = { providers: {} };
        root = process.cwd();
      }
      if (!provider) fail(`--provider is required: ${providerNames(config).join(", ")}`);
      if (sub === "install" || sub === "update") return skills.install(config, provider, scope, root, { force }).forEach((e) => console.log(`installed ${e}`));
      if (sub === "uninstall") return skills.uninstall(config, provider, scope, root).forEach((e) => console.log(`removed ${e}`));
      if (sub === "list") return skills.installed(config, provider, scope, root).forEach((u) => console.log(`${u.version ?? "missing"}\t${u.entry}`));
      return fail("skills install|update|uninstall|list --provider <name> [--scope user|project]");
    }

    case "labels": {
      const { config, gh } = ctx();
      if (sub === "sync") {
        const r = labelsSync(config, gh, { prune: flag("--prune"), dryRun: flag("--dry-run") });
        r.steps.forEach((s) => console.log(s));
        r.warnings.forEach((w) => console.log(`warning: ${w}`));
        return console.log(r.steps.length ? "" : "labels already in sync");
      }
      if (sub === "check") {
        const r = labelsCheck(config, gh);
        if (flag("--json")) console.log(JSON.stringify(r, null, 2));
        else [...r.problems, ...r.warnings.map((w) => `warning: ${w}`)].forEach((l) => console.log(l));
        return process.exit(r.problems.length ? 1 : 0);
      }
      return fail("labels sync|check");
    }

    case "overseer": {
      const root = repoRoot();
      const dir = stateDir(primaryRoot(root));
      // Inside Paseo, the session's own agent id: the engine briefs it, and the board opens its conversation.
      const paseoAgentId = process.env.PASEO_AGENT_ID || null;
      const refused = (r) => {
        if (r.busy) fail("another overseer is claiming right now; run apm-flow overseer status");
        console.error(`another overseer is online: ${overseer.describe(r.other)}. Stop, or take over with --force if the maintainer says so.`);
        process.exit(1);
      };
      if (sub === "start") {
        const { config, gh } = ctx();
        const r = overseer.claimOverseer(dir, { force: flag("--force"), paseoAgentId });
        if (!r.ok) refused(r);
        let pre = null;
        try {
          pre = runPreflight({ config, root, dir, probe: defaultProbe(root) });
        } catch (e) {
          ignore("preflight could not run: the overseer starts without a preflight section", e);
        }
        return console.log(overseerStart({ config, dir, store: configStore(root), claim: r, gh, preflight: pre }));
      }
      if (sub === "checkpoint") {
        const c = checkpoint(dir);
        console.log(c.out);
        return process.exit(c.ok ? 0 : 1);
      }
      if (sub === "claim") {
        const r = overseer.claimOverseer(dir, { force: flag("--force"), mine: option("--id", null), paseoAgentId });
        if (!r.ok) refused(r);
        if (r.resumed) return console.log(`overseer ${r.lock.id} online (claim refreshed)`);
        if (r.other) console.log(`took over from ${overseer.describe(r.other)}`);
        return console.log(`overseer ${r.lock.id} online; release it with: apm-flow overseer release ${r.lock.id}`);
      }
      if (sub === "release") {
        if (!rest[0]) fail("overseer release <id>");
        const err = overseer.releaseOverseer(dir, rest[0]);
        if (err) fail(err);
        return console.log(`overseer ${rest[0]} offline`);
      }
      if (sub === "status" || !sub) {
        const lock = overseer.activeOverseer(dir);
        const agent = overseer.readOverseer(dir)?.agent;
        return console.log(`${lock ? overseer.describe(lock) : "no overseer session online"}${agent ? `; the engine's overseer agent is ${agent.agentId}` : ""}`);
      }
      if (sub === "say") {
        try {
          const n = writeNarrative(dir, { now: option("--now", ""), stuck: option("--stuck", ""), needs: option("--needs", ""), by: paseoAgentId ? `overseer:${paseoAgentId}` : (process.env.USER || null) });
          return console.log(`status recorded at ${n.at}`);
        } catch (e) {
          return fail(e.message);
        }
      }
      if (sub === "watch") {
        const w = readWatch(dir);
        if (flag("--json")) return console.log(JSON.stringify({ ...w, narrative: readNarrative(dir) }, null, 2));
        return console.log(w.facts.length ? w.facts.map((f) => `- ${f.text}`).join("\n") : `nothing stuck${w.at ? ` (as of ${w.at})` : " (the engine has not ticked yet)"}`);
      }
      return fail("overseer start [--force] | checkpoint | claim [--id <yours>] [--force] | release <id> | status | say --now <t> --stuck <t> --needs <t> | watch [--json]");
    }
    case "merge": {
      // The engine's merge for one PR, by hand (workflow/spec/merge.md): the same gate (the maintainer approved the
      // head, no Fail verdict on it, green checks) and the same merge and cleanup, with the bot identity.
      if (!/^\d+$/.test(sub || "")) fail("merge <pr> [--paseo] [--json]");
      const { config, gh } = ctx();
      const dir = stateDir(primaryRoot(config.root));
      let paseo = null;
      if (flag("--paseo")) {
        try {
          paseo = await connectEngine();
        } catch (e) {
          console.error(e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${String(e?.message || e).split("\n")[0]}`);
          return process.exit(1);
        }
      }
      let r;
      try {
        const engine = cliEngine(config, gh, dir, { store: configStore(config.root), refresh: false, backend: paseo ? paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) : null });
        r = await mergeNow(engine, Number(sub), { gh: await botGh(config), read: gh });
      } finally {
        await paseo?.close();
      }
      if (flag("--json")) console.log(JSON.stringify(r, null, 2));
      else console.log(describeMerge(r));
      return process.exit(r.state === "merged" ? 0 : r.state === "not-ready" ? 3 : 1);
    }
    case "start": {
      const { config } = ctx();
      const dir = stateDir(primaryRoot(config.root));
      const num = (name) => {
        const v = option(name, null);
        if (v != null && !/^#?\d+$/.test(v)) fail(`${name} takes a number`);
        return v == null ? null : Number(v.replace("#", ""));
      };
      const effort = option("--effort", null);
      if (effort != null && !EFFORT_LEVELS.includes(effort)) fail(`--effort is one of ${EFFORT_LEVELS.join(", ")}`);
      const usageLine = `start <${START_ROLES.join("|")}> <n> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <level>] [--force] [--json]`;
      try {
        const fromAgent = Boolean(process.env.PASEO_AGENT_ID);
        if (fromAgent) {
          if (flag("--force")) fail("--force is maintainer-only and cannot be used from an agent session");
          const reqProvider = option("--provider", null);
          if (reqProvider && !roleProviders(config, sub).includes(reqProvider)) {
            fail(`provider "${reqProvider}" is not allowed for role ${sub} in the active profile`);
          }
          if (option("--model", null)) fail("--model override is maintainer-only from an agent session");
        }
        const job = startJob({
          role: sub, target: rest[0] ?? null, issue: num("--issue"), pr: num("--pr"), phase: option("--phase", null),
          provider: option("--provider", null), model: option("--model", null), effort, force: flag("--force"),
          by: option("--by", os.userInfo().username), snapshot: readSnapshot(dir),
        });
        if (fromAgent) {
          const auth = engineTick.authorizeAgentCreation({ config, repo: repoSlug(config.root) }, {
            role: job.role,
            ref: { issue: job.issue, pr: job.pr },
            job,
            priorRuns: listEngineRuns(dir),
          });
          if (!auth.allowed) fail(`cannot start ${job.role}: ${auth.reason} (maintainer approval required)`);
        }
        const queued = queueStart(dir, job);
        if (flag("--json")) return console.log(JSON.stringify(queued, null, 2));
        return console.log(queued.added
          ? `queued ${describeJob(job)}; the engine admits and starts it on its next tick (apm-flow engine status)`
          : `already queued: ${describeJob(job)}`);
      } catch (e) {
        if (e.code === "USAGE") fail(`${e.message}\n${usageLine}`);
        throw e;
      }
    }
    case "status": {
      const { config, gh: liveGh } = ctx();
      const fast = flag("--fast");
      const dir = stateDir(config.root);
      // The engine's snapshot while it is fresh (engine/snapshot.mjs): one GraphQL read instead of a scan per item.
      const snap = freshSnapshot(dir, { repo: repoSlug(config.root) });
      const gh = snap ? snapshotGh(liveGh, snap) : liveGh;
      const sum = summarize(scan(config, gh, { withUnanswered: !fast }));
      // Runs come from the run registry only (engine/runs.mjs): live runs, and runs lost, failed or ended without a
      // report. Pauses and holds come from the runtime layer; decisions from the engine.
      const runs = listEngineRuns(dir);
      const live = runs.filter((r) => ACTIVE_STATES.includes(r.state) || r.state === "suspended");
      const attention = attentionRuns(runs);
      const store = configStore(config.root);
      const gates = runtimeGates(store);
      let dispatchPause = null;
      try {
        dispatchPause = store.runtime({ kind: "pause" }).find((e) => !e.provider) ?? null;
      } catch (e) {
        ignore("runtime records unreadable: dispatch is shown as not paused", e);
      }
      const off = dispatchPause
        ? {
            state: dispatchPause.noNew ? "no-new" : !dispatchPause.hard && live.length > 0 ? "draining" : "off",
            since: dispatchPause.at,
            by: dispatchPause.by,
            reason: dispatchPause.reason ?? null,
            hard: Boolean(dispatchPause.hard),
            noNew: Boolean(dispatchPause.noNew),
            until: dispatchPause.until ?? null,
            drainingRuns: !dispatchPause.hard ? live.length : 0,
            stopped: Array.isArray(dispatchPause.stopped) ? dispatchPause.stopped : [],
          }
        : { state: "on", stopped: [] };
      const dispatchLine = dispatchPause
        ? off.state === "no-new"
          ? `dispatch: no new work (finishing in-flight${live.length ? `, ${live.length} ${live.length === 1 ? "run" : "runs"} active` : ""}, since ${dispatchPause.at} by ${dispatchPause.by}${dispatchPause.reason ? `: ${dispatchPause.reason}` : ""})`
          : off.state === "draining"
            ? `dispatch: draining (${live.length} ${live.length === 1 ? "run" : "runs"} left, since ${dispatchPause.at} by ${dispatchPause.by}${dispatchPause.reason ? `: ${dispatchPause.reason}` : ""})`
            : `dispatch: off since ${dispatchPause.at} by ${dispatchPause.by}${dispatchPause.hard ? " (hard off)" : ""}${dispatchPause.reason ? `: ${dispatchPause.reason}` : ""}`
        : gates.paused.all
          ? `dispatch: ${gates.paused.all}`
          : null;
      const pauses = [...(dispatchLine ? [dispatchLine] : []), ...Object.entries(gates.paused.providers).map(([p, why]) => `${p}: ${why}`)];
      const openDecisions = engineDecisions.openDecisions(dir);
      const promotions = recentPromotions(dir);
      const liveText = live.length ? `\n\nRuns:\n${live.map((r) => `  ${formatRun(r)}`).join("\n")}` : "";
      const runsText = attention.length ? `\n\nRuns needing attention:\n${attention.map((r) => `  ${formatRun(r)}`).join("\n")}` : "";
      const pausedText = pauses.length ? `\n\nPaused:\n${pauses.map((p) => `  ${p}`).join("\n")}` : "";
      const stoppedRuns = off.stopped || [];
      const stoppedText = stoppedRuns.length
        ? `\n\nStopped by hard off (requeued on resume):\n${stoppedRuns.map((s) => `  ${s.run}  ${s.role}${s.phase ? ` (${s.phase})` : ""}  ${s.pr ? `PR #${s.pr}` : `#${s.issue}`}`).join("\n")}`
        : "";
      const heldText = gates.held.length ? `\n\nHeld:\n${gates.held.map((h) => `  ${h.pr ? `PR #${h.pr}` : `#${h.issue}`}: ${h.reason}`).join("\n")}` : "";
      const decisionsText = openDecisions.length ? `\n\nOpen decisions:\n${openDecisions.map((d) => `  ${engineDecisions.describeDecision(d)}`).join("\n")}` : "";
      const promotedText = promotions.length ? `\n\nPromoted from Backlog (24 h):\n${promotions.map((p) => `  ${formatPromotion(p)}`).join("\n")}` : "";
      const queue = readMergeQueue(dir);
      const mergeQueue = queue ? { ...queue, merged: recentMerges(dir) } : null;
      const queueText = mergeQueue ? `\n\n${formatMergeQueue(mergeQueue)}` : "";
      const snapText = snap ? `\nSnapshot     ${Math.round(snapshotAge(snap) / 1000)}s old (apm-flow engine tick refreshes it)` : "";
      console.log(flag("--json") ? JSON.stringify({ ...sum, runs: live, attention, off, paused: gates.paused, held: gates.held, decisions: openDecisions, promotions, snapshot: snap ? { at: snap.at } : null, mergeQueue, needsUser: needsUser(sum) }, null, 2) : `${formatSummary(sum)}${snapText}${liveText}${runsText}${pausedText}${stoppedText}${heldText}${decisionsText}${queueText}${promotedText}`);
      return process.exit(needsUser(sum) ? 1 : 0);
    }
    case "pool": {
      const { config, gh } = ctx();
      const gates = runtimeGates(configStore(config.root));
      const { items, notes } = pool(config, gh, backlogBudget(config, readUsage(stateDir(primaryRoot(config.root))), Date.now(), { pausedProviders: gates.paused.providers }));
      return [...items, ...notes].forEach((l) => console.log(l));
    }
    case "promote": {
      const { config, gh } = ctx();
      if (!/^\d+$/.test(sub || "")) fail("promote <issue> [--provider <name>]");
      const prefix = config.agentPrefix ? `${resolveProvider(config, option("--provider", config.dispatch.provider)).prefix} ` : "";
      const c = promote(config, gh, Number(sub), prefix);
      return console.log(`#${sub} Backlog -> PendingPick (${c.why})`);
    }
    case "hold": {
      // A runtime hold entry (workflow/spec/config.md): the engine's admission refuses work on that issue or PR.
      const { store, root } = v2ctx();
      if (sub === "ls" || sub === "list") return emit(cmd, () => v2.runtimeList(store, { json: flag("--json"), kind: "hold" }));
      const by = byLogin(root);
      if (sub === "release") return emit(cmd, () => v2.unhold(store, argv[2], { by }));
      return emit(cmd, () => v2.hold(store, sub, { ...timing(), reason: option("--reason"), by }));
    }
    case "verdict": {
      const { gh, config } = ctx();
      if (sub === undefined) {
        // Every open PR that carries a verdict label (what the dispatcher does at the start of each run).
        const all = sweepVerdicts(gh, config);
        for (const r of all) console.log(r.error ? `PR #${r.pr}: not synced: ${r.error}` : describeVerdict(r.pr, r.result ?? { verdict: null, label: null }));
        if (all.some((r) => r.error)) process.exitCode = 1;
        return all.length ? undefined : console.log("no open PR carries a verdict label");
      }
      if (!/^\d+$/.test(sub)) fail("verdict [<pr>]");
      const r = syncVerdict(gh, config, Number(sub));
      return console.log(r ? describeVerdict(Number(sub), r) : `PR #${sub}: skipped (not open, or no verdict labels listed in labels)`);
    }
    case "admit": {
      const { config, gh } = ctx();
      const num = (name) => {
        const v = option(name, null);
        if (v != null && !/^\d+$/.test(v)) fail(`${name} takes a number`);
        return v == null ? null : Number(v);
      };
      const role = option("--role", null);
      if (!RUN_ROLES.includes(role)) fail(`admit --role <${RUN_ROLES.join("|")}> [--issue <n>] [--pr <n>] ...`);
      const effort = option("--effort", null);
      if (effort != null && !EFFORT_LEVELS.includes(effort)) fail(`--effort is one of ${EFFORT_LEVELS.join(", ")}`);
      flag("--dry-run"); // admit never starts anything; accepted so a dry run can be asked for explicitly
      const job = {
        role, issue: num("--issue"), pr: num("--pr"), phase: option("--phase", undefined), provider: option("--provider", null), model: option("--model", null),
        effort, force: flag("--force"), continuation: flag("--continue"),
      };
      const dir = stateDir(primaryRoot(config.root));
      // Quota from the engine's cached Paseo usage report, as the engine's own admission reads it.
      const d = admit(job, gatherAdmitContext(config, dir, { store: configStore(config.root), gh, job, providerStatus: recoveryProviderStatus({ config, dir }) }));
      console.log(flag("--json") ? JSON.stringify(d, null, 2) : formatAdmit(d));
      return process.exit(d.ok ? 0 : 3);
    }
    case "decide": {
      const dir = stateDir(primaryRoot(repoRoot()));
      if (sub === "list") {
        const all = flag("--all");
        if (flag("--json")) return console.log(JSON.stringify(all ? engineDecisions.allDecisions(dir) : engineDecisions.openDecisions(dir), null, 2));
        return console.log(formatDecisions(dir, { all }));
      }
      if (sub === "show") {
        const id = positional(2)[0];
        if (!id) fail("decide show <id> [--json]");
        const d = engineDecisions.readDecision(dir, id);
        if (!d) {
          console.error(`no decision ${id}`);
          return process.exit(1);
        }
        return console.log(flag("--json") ? JSON.stringify(d, null, 2) : formatDecision(d));
      }
      const fromAgent = Boolean(process.env.PASEO_AGENT_ID);
      // Who answered: the overseer agent inside Paseo, else the person at the shell.
      const by = option("--by", fromAgent ? `overseer:${process.env.PASEO_AGENT_ID.slice(0, 8)}` : os.userInfo().username);
      if (sub === "recommend") {
        const [id, choice] = positional(2);
        const why = option("--why", null);
        if (!id || !choice || !why) fail("decide recommend <id> <option> --why <text>");
        try {
          const d = engineDecisions.recommend(dir, id, choice, { why, by });
          return console.log(`${d.id}: recommended ${d.recommendation.option}; ${d.maintainerOnly ? "the maintainer confirms it" : "answer it with apm-flow decide"}`);
        } catch (e) {
          if (["NO_DECISION", "ANSWERED", "BAD_OPTION", "NO_WHY"].includes(e.code)) fail(e.message);
          throw e;
        }
      }
      const note = option("--note", null);
      const [id, choice] = positional(1);
      if (!id || !choice) fail("decide <id> <option> [--note <text>] | decide recommend <id> <option> --why <text> | decide list [--all] [--json]");
      const existing = engineDecisions.readDecision(dir, id);
      if (existing?.maintainerOnly) {
        if (fromAgent) fail(`decision ${id} is maintainer-only and cannot be answered from an agent session`);
        let maintainers = [];
        try {
          maintainers = ctx().config?.maintainers ?? [];
        } catch (e) {
          ignore("no config: the maintainer check is skipped", e);
        }
        if (maintainers.length && !isMaintainer(by, maintainers)) {
          fail(`decision ${id} is maintainer-only: "${by}" is not in configured maintainers (${maintainers.join(", ")})`);
        }
      }
      try {
        const d = engineDecisions.decide(dir, id, choice, { note, by, fromAgent });
        return console.log(`${d.id}: ${d.answer.option}${d.answer.note ? ` (${d.answer.note})` : ""}; the engine applies it on its next tick`);
      } catch (e) {
        if (["NO_DECISION", "ANSWERED", "BAD_OPTION", "MAINTAINER_ONLY"].includes(e.code)) fail(e.message);
        throw e;
      }
    }
    case "engine": {
      const usageLine = "engine broker --paseo [--agent <id>] [--json] | tick [--no-refresh] [--snapshot-max-age <sec>] [--paseo] [--json] | status [--json] | panel [--json] | runs [--all] [--state <s,...>] [--json] | asks [--json] | run <id> [--json] | signals [--all] [--json] | ack <key>... [--by <who>] | cancel <run> [--by <who>] | retry <run> [--by <who>] | handoff <run> [--to <provider>] [--json] [--by <who>] | permission <run|overseer> <request> deny|once|always [--by <who>]";
      if (sub === "broker") {
        // The fast path: answer pending permission requests from local state, no GitHub call (design 7.3).
        if (!flag("--paseo")) fail("engine broker --paseo [--agent <id>] [--json]");
        const { config } = ctx();
        const dir = stateDir(primaryRoot(config.root));
        let paseo;
        try {
          paseo = await connectEngine();
        } catch (e) {
          console.error(e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${String(e?.message || e).split("\n")[0]}`);
          return process.exit(1);
        }
        try {
          const engine = cliEngine(config, null, dir, { store: configStore(config.root), refresh: false, backend: paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) });
          const r = await brokerPass(engine, { agent: option("--agent", null) });
          if (flag("--json")) console.log(JSON.stringify(r));
          else console.log(`broker: ${r.runs} ${r.runs === 1 ? "run" : "runs"} checked, ${r.pending} waiting for you`);
        } finally {
          await paseo.close();
        }
        return process.exit(0);
      }
      if (sub === "tick") {
        const rawMaxAge = option("--snapshot-max-age");
        let snapshotMaxAgeMs = 0;
        if (rawMaxAge !== null && rawMaxAge !== undefined) {
          const sec = Number(rawMaxAge);
          if (!Number.isFinite(sec) || sec < 0) fail(`--snapshot-max-age must be a non-negative number of seconds (got ${rawMaxAge})`);
          snapshotMaxAgeMs = sec * 1000;
        }
        const { config, gh } = ctx();
        // Engine reads use the GitHub App's installation token when identity: app, keeping the maintainer's personal
        // GraphQL quota for personal actions (approve, Move).
        let readGh = gh;
        let readIdentity = "user";
        if (config.identity === "app") {
          try {
            readGh = await botGh(config);
            readIdentity = "app";
          } catch (e) {
            console.error(`warning: could not mint GitHub App token for engine reads (${String(e?.message || e).split("\n")[0]}); falling back to user gh`);
          }
        }
        const dir = stateDir(primaryRoot(config.root));
        // --paseo: start admitted work as Paseo agents over the engine's own daemon connection (the board's engine
        // host runs every tick this way); without it the tick starts nothing.
        let paseo = null;
        if (flag("--paseo")) {
          try {
            paseo = await connectEngine();
          } catch (e) {
            console.error(e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${String(e?.message || e).split("\n")[0]}`);
            return process.exit(1);
          }
        }
        let r;
        try {
          r = await engineTick(cliEngine(config, readGh, dir, { store: configStore(config.root), refresh: !flag("--no-refresh"), snapshotMaxAgeMs, readIdentity, backend: paseo ? paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) : null }));
        } finally {
          await paseo?.close();
        }
        if (flag("--json")) console.log(JSON.stringify(r, null, 2));
        else if (r.skipped) console.log(`tick skipped: another engine holds the lease (${r.holder.host} pid ${r.holder.pid} since ${r.holder.at})`);
        else {
          const prom = r.promoted?.length ? ` · promoted ${r.promoted.length}` : "";
          console.log(`tick ${r.durationMs} ms · snapshot ${r.snapshot ? `${r.snapshot.issues} issues, ${r.snapshot.prs} PRs` : "none"} · reconciled ${r.reconciled.length} · collected ${r.collected.length} · routed ${r.routed.length} · admitted ${r.admitted.length}${prom} · new signals ${r.signals.length}`);
          for (const e of r.errors) console.error(`error in ${e.step}: ${e.error}`);
        }
        return process.exit(r.errors.length ? 1 : 0);
      }
      const dir = stateDir(primaryRoot(repoRoot()));
      if (sub === "status" || !sub) {
        const runs = listEngineRuns(dir);
        if (flag("--json")) return console.log(JSON.stringify({ health: readJson(path.join(dir, "engine.json"), null), runs: runs.length, attention: attentionRuns(runs), signals: engineSignals.pendingSignals(dir).length, decisions: engineDecisions.openDecisions(dir) }, null, 2));
        return console.log(formatEngineStatus(dir, runs));
      }
      if (sub === "runs") {
        const all = flag("--all");
        const states = option("--state", null)?.split(",").map((s) => s.trim()).filter(Boolean) ?? null;
        const bad = states?.filter((s) => !RUN_STATES.includes(s)) ?? [];
        if (bad.length || (states && !states.length)) {
          console.error(`unknown run state ${bad.join(", ") || "(none given)"}; valid: ${RUN_STATES.join(", ")}`);
          return process.exit(1);
        }
        const runs = listEngineRuns(dir).filter((r) => states ? states.includes(r.state) : all || !["recorded", "cancelled", "failed"].includes(r.state) || attentionRuns([r]).length);
        if (flag("--json")) return console.log(JSON.stringify(runs, null, 2));
        return console.log(runs.length ? runs.map((r) => formatRun(r)).join("\n") : "no runs");
      }
      if (sub === "asks") {
        const asks = pendingPermissions(listEngineRuns(dir), overseer.readOverseer(dir)).sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));
        return console.log(flag("--json") ? JSON.stringify(asks, null, 2) : formatAsks(asks));
      }
      if (sub === "panel") {
        // The board's APM status panel (docs/architecture-v2/06): files only, no GitHub call, no probe.
        const root = repoRoot();
        const config = loadConfig(root);
        return console.log(JSON.stringify(panelState({ config, dir: stateDir(primaryRoot(root)), store: configStore(root) }), null, 2));
      }
      if (sub === "run") {
        const id = positional(2)[0];
        const r = id ? readRun(dir, id) : null;
        if (!r) fail(id ? `no run ${id}` : usageLine);
        if (flag("--json")) return console.log(JSON.stringify({ run: r, events: readEvents(dir, { run: id }) }, null, 2));
        return console.log(`${formatRun(r)}\n${readEvents(dir, { run: id }).map((e) => `  ${e.at} ${e.kind}${e.to ? ` ${e.from ?? "-"} -> ${e.to}` : ""}${e.note ? ` (${e.note})` : ""}${e.by ? ` by ${e.by}` : ""}`).join("\n")}`);
      }
      if (sub === "retry") {
        const by = byLogin(repoRoot());
        const id = positional(2)[0];
        if (!id) fail(usageLine);
        try {
          const job = retryRun(dir, id, { by });
          return console.log(`queued attempt ${job.attempt} of run ${id}; the engine starts it when admit() allows`);
        } catch (e) {
          if (["NO_RUN", "NOT_RETRYABLE"].includes(e.code)) fail(e.message);
          throw e;
        }
      }
      if (sub === "cancel" || sub === "permission" || sub === "handoff") {
        // Both act on the run's agent, over the engine's own Paseo connection.
        const root = repoRoot();
        const by = byLogin(root);
        const [id, request, answer] = positional(2);
        if (!id || (sub === "permission" && (!request || !answer))) fail(usageLine);
        if (sub === "permission" && id === "overseer") {
          let paseo;
          try {
            paseo = await connectEngine();
          } catch (e) {
            fail(e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${String(e?.message || e).split("\n")[0]}`);
          }
          try {
            const engine = { dir, config: loadConfig(root), store: configStore(root), now: () => Date.now() };
            const res = await answerOverseerPermission(engine, request, answer, { by, backend: paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) });
            return console.log(`${res.answer === "deny" ? "denied" : "allowed"} request ${request} of the overseer${res.grant ? `; grant ${res.grant.id} (overseer: ${res.grant.pattern}) applies under every profile` : ""}`);
          } catch (e) {
            if (e.code === "NOT_PENDING") fail(e.message);
            throw e;
          } finally {
            await paseo?.close();
          }
        }
        const r = readRun(dir, id);
        if (!r) fail(`no run ${id}`);
        let paseo = null;
        if (r.backend?.kind === "paseo" && r.backend.agentId) {
          try {
            paseo = await connectEngine();
          } catch (e) {
            if (sub === "permission") fail(e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${String(e?.message || e).split("\n")[0]}`);
          }
        }
        const backend = paseo ? paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) }) : null;
        const config = loadConfig(root);
        const engine = { dir, config, store: configStore(root), now: () => Date.now() };
        try {
          if (sub === "handoff") {
            const res = await handOffRun(engine, id, { to: option("--to") || null, by, backend });
            if (flag("--json")) return console.log(JSON.stringify(res));
            return console.log(`run ${id} handed off to ${res.to}${res.available ? "" : " (it has no quota yet either; the work waits there)"}`);
          }
          if (sub === "cancel") {
            const next = await cancelRun(engine, id, { by, backend });
            return console.log(`run ${id} cancelled${next.note && next.note.includes("failed") ? ` (${next.note})` : ""}`);
          }
          if (!backend) fail(`run ${id} has no Paseo agent to answer`);
          const res = await answerPermission(engine, id, request, answer, { by, backend });
          return console.log(`${res.answer === "deny" ? "denied" : "allowed"} request ${request} of run ${id}${res.grant ? `; grant ${res.grant.id} (${res.grant.role}: ${res.grant.pattern}) applies under every profile` : ""}`);
        } catch (e) {
          if (["NO_RUN", "ENDED", "NOT_PENDING", "NOT_WAITING", "NO_TARGET"].includes(e.code)) fail(e.message);
          throw e;
        } finally {
          await paseo?.close();
        }
      }
      if (sub === "signals") {
        const sigs = flag("--all") ? engineSignals.allSignals(dir) : engineSignals.pendingSignals(dir);
        if (flag("--json")) return console.log(JSON.stringify(sigs, null, 2));
        return console.log(sigs.length ? sigs.map((x) => `${x.key}  ${x.text}${x.ack ? ` (acked by ${x.ack.by ?? "-"})` : ""}`).join("\n") : "no pending signals");
      }
      if (sub === "ack") {
        const by = option("--by", process.env.PASEO_AGENT_ID ? `overseer:${process.env.PASEO_AGENT_ID.slice(0, 8)}` : os.userInfo().username);
        const keys = positional(2);
        if (!keys.length) fail(usageLine);
        const r = engineSignals.ackSignals(dir, keys, { by });
        if (r.missing.length) console.error(`not queued: ${r.missing.join(", ")}`);
        if (r.acked.length) console.log(`acked ${r.acked.join(", ")}`);
        return process.exit(r.missing.length ? 1 : 0);
      }
      return fail(usageLine);
    }
    case "pr-assets": {
      // Screenshots to the pr-assets branch (design 7.3): apm-flow pr-assets push <pr> <file...> [--agent <name>]
      if (sub !== "push") fail("pr-assets push <pr> <file...> [--agent <name>]");
      const [pr, ...files] = positional(2);
      try {
        const urls = pushPrAssets({ cwd: process.cwd(), pr: Number(pr), files, agent: option("--agent", process.env.APM_AGENT || "apm"), log: (m) => console.error(m) });
        return console.log(urls.join("\n"));
      } catch (e) {
        return fail(e.message);
      }
    }
    case "webhook": {
      // The maintainer's own gh identity: hooks need admin rights (see workflow/lib/webhook.mjs).
      if (sub === "secret") return console.log(webhook.generateSecret());
      if (sub !== "setup" && sub !== "status") fail(usage(cmd));
      const wgh = webhook.makeWebhookGh(repoRoot());
      let repoList = options("--repo");
      if (!repoList.length) repoList = [wgh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])];
      const url = option("--url", undefined);
      try {
        if (sub === "setup") {
          const secret = flag("--secret-stdin") ? fs.readFileSync(0, "utf8").trim() : process.env.APM_WEBHOOK_SECRET;
          for (const r of repoList) {
            const done = webhook.setupHook(wgh, r, { url, secret });
            for (const a of done.actions) console.log(`${r}: ${a.action} hook ${a.id} (secret written)`);
          }
          return;
        }
        const asJson = flag("--json");
        const reports = repoList.map((r) => webhook.hookStatus(wgh, r, { url }));
        console.log(asJson ? JSON.stringify(reports, null, 2) : webhook.formatStatus(reports));
        if (!webhook.statusOk(reports)) process.exit(1);
        return;
      } catch (e) {
        return fail(e.message);
      }
    }
    case "pr-label": {
      const { gh, config } = ctx();
      if (!/^\d+$/.test(sub || "") || !rest[0]) fail("pr-label <pr> <state|none>");
      return console.log(`PR #${sub}: ${prLabel(gh, Number(sub), rest[0], config)}`);
    }
    case "issue-state": {
      const { gh } = ctx();
      if (!/^\d+$/.test(sub || "") || !rest[0]) fail("issue-state <issue> <state>");
      return console.log(`#${sub}: ${issueState(gh, Number(sub), rest[0])}`);
    }
    case "ci": {
      const timeout = Number(option("--timeout", "30"));
      const json = flag("--json");
      const head = option("--head", "");
      if (!/^\d+$/.test(sub || "") || !(timeout > 0) || (head && !/^[0-9a-f]{7,40}$/i.test(head))) fail("ci <pr> [--timeout <minutes>] [--head <sha>] [--json]");
      const { gh } = ctx();
      // In the PR branch's own checkout, the commit to gate is this HEAD, which may not be on GitHub yet.
      const git = (...a) => {
        try {
          return execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        } catch {
          return "";
        }
      };
      const expect = head ? { sha: head.toLowerCase() } : { sha: git("rev-parse", "HEAD"), branch: git("symbolic-ref", "--short", "-q", "HEAD") };
      const v = await ci.waitCi(() => ci.fetchCi(gh, Number(sub), expect.branch === "" ? null : expect), { timeoutMs: timeout * 60_000 });
      console.log(json ? JSON.stringify(v, null, 2) : ci.formatCi(v));
      return process.exit(ci.ciExit(v.state));
    }
    case "audit": {
      const { config, gh } = ctx();
      return audit(config, gh, { dryRun: flag("--dry-run"), fix: flag("--fix"), dir: stateDir(primaryRoot(config.root)) }).forEach((l) => console.log(l));
    }
    case "report": {
      if (["parse", "template"].includes(sub)) return reportCommand(sub);
      if (sub && !sub.startsWith("-")) fail(usage(cmd));
      const { config, gh } = ctx();
      const msg = report(config, gh, { force: flag("--force"), dryRun: flag("--dry-run") });
      return msg && console.log(msg);
    }
    case "quota": {
      const { config } = ctx();
      const json = flag("--json");
      if (sub === "set") {
        const prov = option("--provider", null);
        const enabledRaw = option("--enabled", null);
        const pauseRaw = option("--pause", null);
        const backlogRaw = option("--backlog", null);
        if (enabledRaw === null && pauseRaw === null && backlogRaw === null) {
          fail("quota set [--enabled true|false] [--pause <1-100>] [--backlog <1-100>] [--provider <name>]");
        }
        if (prov) {
          try {
            resolveProvider(config, prov);
          } catch (e) {
            fail(e.message);
          }
        }
        const updates = {};
        if (enabledRaw !== null) {
          if (!["true", "false"].includes(enabledRaw)) fail("--enabled must be true or false");
          updates[prov ? `quota.providers.${prov}.enabled` : "quota.enabled"] = enabledRaw === "true";
        }
        if (pauseRaw !== null) {
          const pct = Number(pauseRaw);
          if (!Number.isFinite(pct) || pct <= 0 || pct > 100) fail("--pause must be a number from 1 to 100");
          updates[prov ? `quota.providers.${prov}.pausePercent` : "quota.pausePercent"] = pct;
        }
        if (backlogRaw !== null) {
          if (prov) fail("--backlog applies to dispatch.backlog.quotaPercent globally; omit --provider");
          const bp = Number(backlogRaw);
          if (!Number.isFinite(bp) || bp <= 0 || bp > 100) fail("--backlog must be a number from 1 to 100");
          updates["dispatch.backlog.quotaPercent"] = bp;
        }
        setPersonal(config.root, updates);
        const next = loadConfig(config.root);
        const out = { quota: next.quota, backlogQuotaPercent: next.dispatch.backlog.quotaPercent };
        return console.log(json ? JSON.stringify(out, null, 2) : `updated your local profile ${next.v2.profile.name}: quota.enabled=${next.quota.enabled}, pausePercent=${next.quota.pausePercent}%, backlog=${next.dispatch.backlog.quotaPercent}%${prov ? `, provider ${prov}=${JSON.stringify(next.quota.providers?.[prov] ?? {})}` : ""}`);
      }
      if (sub && !sub.startsWith("-")) fail(usage(cmd));
      // Read only: the engine caches Paseo's usage report and writes or clears quota pauses every tick.
      const dir = stateDir(primaryRoot(config.root));
      const usageReport = readUsage(dir);
      const status = recoveryProviderStatus({ config, dir });
      const pauses = {};
      for (const e of configStore(config.root).runtime({ kind: "pause" })) if (e.provider) pauses[e.provider] ??= `${e.reason || "no reason"}${typeof e.until === "string" ? ` until ${e.until}` : ""}, by ${e.by}`;
      if (json) return console.log(JSON.stringify({ usage: usageReport, pauses, providers: Object.fromEntries(Object.keys(config.quota.providers || {}).concat(roleProviders(config, "implementer")).map((t) => [t, status(t)])) }, null, 2));
      console.log(usageReport ? `Paseo usage read ${usageReport.at}` : "no Paseo usage report yet: the engine writes it on every tick (open the APM board in Paseo)");
      return console.log(formatQuota(config, usageReport, pauses, Date.now(), status).join("\n"));
    }
    case "corrections": {
      const bodyFile = option("--body-file", "");
      const root = repoRoot();
      let body;
      let files;
      try {
        if (bodyFile) {
          body = fs.readFileSync(path.resolve(bodyFile), "utf8");
          files = review.changedFiles(root, option("--base", review.defaultBase(root)));
        } else {
          if (!/^\d+$/.test(sub || "")) fail("corrections <pr> | corrections --body-file <f> [--base <ref>]");
          const pr = makeGh(root).json("pr", "view", sub, "--json", "body,files");
          body = pr.body || "";
          files = (pr.files || []).map((f) => f.path);
        }
      } catch (e) {
        fail(e.message);
      }
      const problems = corrections.checkCorrections(corrections.parseCorrections(body), files, repoCheckNames(root));
      if (!problems.length) return console.log("ok");
      console.log(problems.join("\n"));
      process.exitCode = 1;
      return;
    }
    case "review": {
      if (sub !== "plan") fail("review plan [--base <ref>] [--json]");
      const config = loadRepoConfig();
      const base = option("--base", review.defaultBase(config.root));
      // A headless agy reviewer gets the repository's read-only rules for this checkout, filled in from
      // the primary checkout's config, not the branch's.
      let slices;
      try {
        const primary = loadConfig(primaryRoot(config.root));
        slices = review.plan(config, review.changedFiles(config.root, base), { base, settingsFor: (p) => agy.settingsFor(primary, p, "reviewer", config.root) });
      } catch (e) {
        fail(e.message);
      }
      return console.log(flag("--json") ? JSON.stringify({ base, slices }, null, 2) : review.formatPlan(slices));
    }
    case "agy-settings": {
      // For agy runs the overseer starts itself (a verifier, a planner): pass the printed file with --settings.
      const role = option("--role", "");
      if (!role) fail("agy-settings --role <role> [--cwd <dir>]");
      const cwd = path.resolve(option("--cwd", process.cwd()));
      // The rules, the paths and the commands all come from the primary checkout of <dir>'s repository, never from a
      // PR branch's own config, which could widen what its verifier may read.
      let config;
      try {
        config = loadConfig(primaryRoot(cwd));
      } catch (e) {
        fail(e.message);
      }
      try {
        return console.log(agy.writeRoleSettings(config, role, cwd));
      } catch (e) {
        return fail(e.message);
      }
    }
    case "state": {
      return console.log(stateDir(repoRoot()));
    }
    case "stats": {
      const config = loadRepoConfig();
      const by = option("--by", "role");
      if (!stats.GROUP_BY.includes(by)) fail(`apm-flow stats: --by is one of ${stats.GROUP_BY.join(", ")}`);
      let since;
      try {
        since = stats.parseSince(option("--since", "30d"));
      } catch (e) {
        fail(`apm-flow stats: ${e.message}`);
      }
      const runs = stats.collect(config, { root: primaryRoot(config.root), since });
      const rows = stats.group(runs, by);
      const asks = askStats(stateDir(primaryRoot(config.root)), { since: since || null });
      // GitHub is read only with --quality: the board's Stats view runs plain `stats --json` and stays offline.
      let quality = null;
      if (flag("--quality")) {
        const limit = Number(option("--limit", "200"));
        if (!Number.isInteger(limit) || limit < 1) fail("apm-flow stats: --limit is a positive integer");
        try {
          quality = qualityStats({ ...readQualityInputs(makeGh(config.root), { since: since || null, limit, appSlug: config.appSlug }), since: since || null, config });
        } catch (e) {
          fail(`apm-flow stats --quality: ${e.message}`);
        }
      }
      if (flag("--json")) return console.log(JSON.stringify({ since: since ? new Date(since).toISOString() : null, by, groups: rows, runs, asks, ...(quality ? { quality } : {}) }, null, 2));
      return console.log(stats.format(rows, by, { runs, since }) + formatAskStats(asks) + (quality ? formatQuality(quality) : ""));
    }

    case "schedule": {
      const { config } = ctx();
      const slug = repoSlug(config.root);
      const kind = option("--format", schedule.platformKind());
      const named = argv.slice(2);
      const jobs = sub === "print" ? named.slice(0, 1) : named.length ? named : config.schedule.jobs;
      if (!jobs.length || jobs.some((j) => !SCHEDULE_JOBS.includes(j))) fail(`jobs: ${SCHEDULE_JOBS.join(", ")}`);
      const bin = fs.realpathSync(process.argv[1]);
      const tools = ["git", "gh", "node", ...providerNames(config).map((p) => (config.providers[p]?.command || [p])[0])];
      const spec = (job) => ({
        name: schedule.unitName(slug, job),
        program: [process.execPath, bin, ...schedule.JOBS[job]],
        cwd: config.root,
        pathEnv: schedule.jobPath(tools),
        intervalMinutes: config.schedule.intervalMinutes,
        logFile: path.join(stateDir(config.root), "logs", `${job}.log`),
      });
      if (sub === "print") {
        const s = spec(jobs[0]);
        if (kind === "launchd") return console.log(schedule.renderLaunchd(s));
        if (kind === "systemd") {
          const u = schedule.renderSystemd(s);
          return console.log(`# ${s.name}.service\n${u.service}\n# ${s.name}.timer\n${u.timer}`);
        }
        return console.log(schedule.renderCron(s));
      }
      if (kind === "cron") fail(`No launchd or systemd here. Add this to your crontab:\n${jobs.map((j) => schedule.renderCron(spec(j))).join("\n")}`);
      if (sub === "install") return jobs.forEach((j) => console.log(`installed ${schedule.install(kind, spec(j)).join(", ")}`));
      if (sub === "uninstall") return jobs.forEach((j) => console.log(`removed ${schedule.uninstall(kind, schedule.unitName(slug, j)).join(", ")}`));
      return fail("schedule install|uninstall|print <job...>");
    }

    case "identity": {
      if (sub === "path") return console.log(WRAPPER_DIR);
      if (sub === "token") {
        // Reads only the identity setting, never the whole config: a newer config schema must not stop a token.
        // APM_IDENTITY=app is a promise to write as the App: every problem is an error, never an empty token.
        // The wrappers run this with APM_IDENTITY=human (so apm-flow's own gh/git skip them) and pass the caller's value on.
        const forced = process.env.APM_IDENTITY === "app" || process.env.APM_IDENTITY_FORCED === "app";
        const stop = (why) => {
          console.error(`apm-flow identity: ${why}\nRefusing to fall back to your own GitHub login. Fix the App setup (apm-flow doctor, apm-flow identity guide), or run with APM_IDENTITY=human to write as yourself.`);
          process.exit(1);
        };
        let root;
        try {
          root = repoRoot();
        } catch (e) {
          if (!flag("--optional")) throw e;
          if (forced) stop("not inside a git repository, so there is no App to mint a token for");
          return;
        }
        if (flag("--optional")) {
          let settings;
          try {
            settings = identitySettings(root);
          } catch (e) {
            // Unknown whether this repository uses the App: only a promise (APM_IDENTITY=app) makes that an error.
            if (forced) stop(e.message);
            console.error(`apm-flow identity: warning: cannot read the identity setting (${e.message}); not using a GitHub App token`);
            return;
          }
          if (!forced && settings?.identity !== "app") return;
        }
        try {
          return process.stdout.write(await token(repoSlug(root)));
        } catch (e) {
          return stop(`could not mint a GitHub App token: ${e.message}`);
        }
      }
      if (sub === "facts") return console.log(JSON.stringify(await ident.appFacts(option("--slug", null) || repoSlug(repoRoot()))));
      if (sub === "check") {
        // One answer to "who do agents write as": doctor's identity checks only. Exit 1 on a failed check.
        const root = repoRoot();
        const results = identityChecks(loadConfig(root), defaultProbe(root), { offline: flag("--offline"), root });
        const bad = failures(results).length;
        console.log(flag("--json") ? JSON.stringify({ ok: !bad, checks: results }, null, 2) : formatDoctor(results));
        return process.exit(bad ? 1 : 0);
      }
      return identityCommand(sub);
    }

    case "hooks": {
      if (!["install", "uninstall", "status"].includes(sub)) fail("hooks install|uninstall|status --provider <name>");
      const provider = option("--provider");
      const scope = option("--scope", "user");
      if (!provider || !["user", "project"].includes(scope)) fail("--provider <name> [--scope user|project]");
      const root = repoRoot();
      return console.log(hooks(sub, loadRepoConfig(root), provider, scope, root));
    }

    case "memory": {
      const root = repoRoot();
      const rel = loadRepoConfig(root).verifierMemory;
      // In a linked worktree a git-ignored memory is the primary checkout's file.
      const file = memoryFile(root, rel);
      if (sub === "path") return console.log(file === path.join(root, rel) ? rel : file);
      if (!fs.existsSync(file)) fail(`${rel} is missing. Run \`apm-flow init\` or the apm-setup skill.`);
      const text = fs.readFileSync(file, "utf8");
      if (sub === "check") {
        const problems = checkMemory(text);
        console.log(problems.length ? problems.map((p) => `- ${p}`).join("\n") : `${rel}: ok`);
        return process.exit(problems.length ? 1 : 0);
      }
      if (sub === "collect") {
        const n = option("--pr") || option("--issue");
        if (!/^\d+$/.test(n || "")) fail("memory collect --pr <n>|--issue <n>");
        const { config, gh } = ctx();
        const { text: next, added } = collectProposals(text, envelope.latestReport(gh.issueItems(Number(n)), config));
        if (added.length) fs.writeFileSync(file, next);
        console.log(added.length ? `added ${added.length} to ${rel}${isTracked(root, rel) ? "; land it in a PR" : ""}` : "nothing new to add");
        return process.exit(checkMemory(next).length ? 1 : 0);
      }
      if (sub !== "add") fail("memory path|check|add|collect");
      const section = option("--section");
      const entry = positional(2).join(" ");
      const out = addEntry(text, section, entry);
      if (!out.added) return console.log("An equivalent entry exists; nothing added.");
      fs.writeFileSync(file, out.text);
      const problems = checkMemory(out.text);
      console.log(`added to ${rel}${problems.length ? `\nnow over the limit, prune it: ${problems.join("; ")}` : ""}`);
      return process.exit(problems.length ? 1 : 0);
    }

    case "feedback": {
      // Options first: they may come before the kind, and what is left after the kind is the text.
      const title = option("--title");
      const bodyFile = option("--body-file");
      const noEnv = flag("--no-env");
      const dryRun = flag("--dry-run");
      const kind = argv[1];
      const usageLine = "feedback <bug|feature|feedback> --title <title> [--body-file <path|->] [--no-env] [--dry-run] [--] [<text>...]";
      if (!Object.hasOwn(feedback.KINDS, kind ?? "")) fail(`${usageLine}\nkind is one of ${Object.keys(feedback.KINDS).join(", ")}`);
      let text = positional(2).join(" ");
      if (bodyFile) {
        let fromFile;
        try {
          fromFile = bodyFile === "-" ? readStdin() : fs.readFileSync(bodyFile, "utf8");
        } catch (e) {
          fail(`${usageLine}\ncannot read --body-file ${bodyFile}: ${e.code || e.message}`);
        }
        text = [text, fromFile].filter((t) => t.trim()).join("\n\n");
      }
      let issue, repo;
      try {
        issue = feedback.feedbackIssue({ kind, title, text, env: noEnv ? null : feedback.environment(skills.VERSION) });
        repo = feedback.kitRepo(feedback.readPackage(skills.PACKAGE_ROOT));
      } catch (e) {
        fail(`${usageLine}\n${e.message}`);
      }
      if (dryRun) return console.log(`${feedback.formatPreview(repo, issue)}\n\n(dry run: nothing was filed)`);
      try {
        return console.log(`filed ${feedback.fileFeedback(repo, issue)}`);
      } catch (e) {
        // Never e.message: it holds the whole command line, body included.
        const why = (e.stderr || "").toString().trim() || (e.signal ? `gh was stopped by ${e.signal}` : `gh exited with status ${e.status ?? "unknown"}`);
        console.error(`could not file the issue on ${repo}: ${why}\nCheck \`gh auth status\`, or retry with --dry-run and file it by hand.`);
        return process.exit(1);
      }
    }

    case "lint": {
      const problems = lintAll(skills.SKILLS_SRC, skills.AGENTS_SRC, CLI_COMMANDS);
      problems.forEach((p) => console.log(p));
      console.log(problems.length ? `${problems.length} problem(s)` : "skills and agents pass");
      return process.exit(problems.length ? 1 : 0);
    }
    default:
      fail(`Unknown command "${cmd}". Run apm-flow help.`);
  }
}

function walk(dir, rel = "") {
  return fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(dir, path.join(rel, e.name)) : [path.join(rel, e.name)]));
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
