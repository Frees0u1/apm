// The text of `apm-flow help`: one line group per command, kept apart from the command handlers (COMMAND_TABLE in
// bin/cli.mjs, and the handler modules in workflow/lib/cli/).
import { CONFIG_PATH, SCHEDULE_JOBS } from "./config.mjs";
import { SECTIONS } from "./memory.mjs";
import * as skills from "./skills.mjs";

export const HELP = `apm-flow ${skills.VERSION}: the APM agent workflow kit

Setup
  setup [--provider <a,b>] [--prune-labels] [--dry-run]
                                            set up this machine and repository in one go: checks the tools and the
                                            GitHub sign-in, then init, labels sync (--prune with --prune-labels),
                                            skills install (for the given or installed agent CLIs) and doctor; stops
                                            with the exact command at anything that needs you, and ends with what is left
  init [--maintainer <login>] [--force]     write .github/apm/config.yml (shared), issue forms and PR template,
                                            and, where missing,
                                            settings.yml and the machine profile "default" (selected when none is)
  init --propose [--json]                   detect the stack and print proposed checks, a CI workflow, lint
                                            presets and permission entries (print only)
  init --checks                             add the proposed checks to the repository config when it has none
  init --ci [--force]                       write the proposed CI workflow when it is missing (--force replaces it)
  config [--json] [--sources|--view]       the effective config: .github/apm/config.yml, settings.yml,
                                            the selected profile, then runtime overrides; --sources names the layer
                                            and the profile selection behind every value;
                                            --view --json: the sources, profiles and permission grants as one object
  config --keys [--json]                    one row for each key: value, level (kit, repo, machine), layer, file label,
                                            key path in the file and change path (pr, board, hand, none)
  config get <key> [--json]                 one effective value
  config explain <key> [--json]             the home file of a key, any runtime override and the chain of values,
                                            layer by layer, and which one wins
  config check [--json]                     schema and coherence check of every layer (settings.yml and each machine
                                            profile by home); exit 1 on an error
  config schema                             the config's JSON Schema
  profile ls|list [--json]                  profiles (* active), the default, repositories and templates
  profile show [<name>|repo:<name>] [--json]
                                            a profile's or template's file (default: the active profile)
  profile use <name> [--repo <owner/repo>] [--drain] [--by <login>]
                                            set the default or select for one repository. With active, switch locally
                                            pinned work on a dropped provider waits, unless --drain lets it finish
  profile use --repo <owner/repo> --clear [--drain]
                                            remove the selection for one repository and use the default
  profile drain <provider> [--yes]          let a provider outside the profile finish its remaining work (no new
                                            work); without --yes it only says what it would do
  profile drop-provider <provider> [<profile>]
                                            remove a provider from a profile everywhere (dispatch.provider,
                                            dispatch.providers, dispatch.roles, review.providers) in one validated
                                            write; prints the command that restores the old values
  profile new <name> [--from repo:<template>|<profile>] [--force]
                                            create a shared profile (local with active), empty or from a copy
  profile set <name> <key> <value> | unset <name> <key>
                                            edit a profile, validated before writing, comments kept
  profile edit <name> --changes <json>      several keys in one validated write ({"key": value, "other": null};
                                            null removes a key)
  profile diff <a> [<b>] [--json]           compare two profiles (repo:<template> too), or one with the effective
                                            config now
  profile save <name> [--force]             save the profile with its overrides
  profile export <name>                     print profile YAML and its storage location
  settings get [<key>] [--repo <owner/repo>] [--json]
                                            what settings.yml holds (the file, not the effective value; config get
                                            shows that)
  settings set <key> <value> | unset <key> [--repo <owner/repo>]
                                            change one machine setting: validated, under one lock, comments kept
  settings edit --changes <json> [--repo <owner/repo>]
                                            several keys in one validated write ({"key": value, "other": null})
  override add <key> <value> [--for <dur>|--until <time>] --reason <text>
                                            change a run-policy value for a while (runtime layer)
  override ls [--json] | rm <id>            list or remove overrides
  pause [--no-new | --now] [--auto-resume | --no-auto-resume] [--provider <p>] [--for <dur>|--until <time>] [--reason <text>]
                                            graceful off (drain: live runs finish and report, nothing new starts);
                                            --no-new stops picking new issues from Ready/Backlog while letting
                                            in-flight issues and PRs finish revise, verify and merge; --now is hard off
                                            (cancel and archive live runs, keeping worktrees and queue); --provider
                                            pauses one provider (admit refuses it and falls back); a quota pause
                                            resumes by itself by default, and --no-auto-resume turns that off
  resume [--provider <p>] [--all] [--restart-stopped | --drop-stopped] [--drop <run,...>]
                                            lift the off state or provider pause; after a hard off, stopped runs are
                                            requeued as continuations unless --drop-stopped (or --drop) is passed
  defer <issue> --reason <text> [--for <dur>|--until <time>|--until-label <glob>]
                                            keep an issue out of the pool, with a reason; --until-label clears
                                            itself once the issue has a matching label
  undefer <issue>                           remove the issue's deferral
  rules add <text> [--for <dur>|--until <time>] [--scope <text>] | ls [--json] | rm|done <id>
                                            standing maintainer instructions
  follow-up add --title <t> --question <q> [--subject <n>] [--hint <text>]... [--until <YYYY-MM-DD>]
                [--at <HH:MM> [--days daily|mon,tue,...]] [--try] [--by <who>]
  follow-up edit <id> [--title <t>] [--question <q>] [--subject <n> | --no-subject]
      [--hint <text>... | --clear-hints] [--add-hint <text>]... [--until <YYYY-MM-DD> | --no-until] [--by <who>] [--json]
      Replace hints with --hint or clear them with --clear-hints. Use --add-hint to append.
  follow-up list [--json] | show <id> [--json] | remove <id> [--by <who>]
  follow-up missing <id> [--allow <key>]... [--ignore <key>]... [--json]   list the items a run could not use, or allow or ignore some
  follow-up seen <id> [--at <report time>] [--by <who>]   mark the report as read (up to --at; default now)
  follow-up schedule <id> --at <HH:MM> [--days daily|mon,tue,...] | --off | --on
  follow-up report <id> [--json]            queue one read-only run that answers the question and stores its report
  follow-up try <id> [--json] [--by <who>]  one trial run now: queues it, or says why not (a pause, no quota, a run live or queued)
                                            questions the maintainer wants answered again; kept in the engine state,
                                            never written to GitHub
  runtime ls [--json] [--all] | prune     every runtime entry with its expiry; prune drops expired ones
  runtime allow --run <id>|--role <role> --for <dur>|--until <time> --reason <text>
                                            let the broker approve what would wait for you (Tier 0 invariants and
                                            deny rules still hold); always expires
  runtime rm <id> | extend <id> --for <dur>|--until <time>
                                            release any runtime entry, or move its expiry
  migrate [--apply] [--all] [--force] [--name <profile>] [--json] [--pick <key>=<source|kit>]... [--per-repo <key>]...
          [--rename <owner/repo>:<name>=<new>]... [--default <profile>]
                                            one-time migrations, a dry run unless --apply. The state rename (docs/configuration.md):
                                            the label, open issues and PRs, live engine state and config;
                                            --apply needs a dispatch-wide pause; --all does every registered repository.
                                            The grant step moves each grant of permissions.yml to an allow entry (needs no pause;
                                            apm-flow before 0.7.4 ignores entries).
                                            The v1 import (only without an active profile): ${CONFIG_PATH} into a local profile (default
                                            "default", made active), PAUSED*, deferred.txt, holds/ and override*.json
                                            into runtime entries, open agents.md lines into runs in state lost; dry
                                            run unless --apply; keeps a backup and never deletes the old files
                                            The layout step (workflow/spec/config.md, P7) converts every registered repository
                                            to settings.yml and machine profiles: the dry run prints the plan and each
                                            conflict; --apply writes nothing while a conflict or an error is open. Answer a
                                            conflict with --pick <key>=<source|kit> (the value of one source), --per-repo <key>
                                            (a value for each repository), --rename <owner/repo>:<name>=<new> (two profiles
                                            with one name) or --default <profile>; repeat a flag for more answers. The old
                                            files are moved into backup/<time>/. A stopped run continues when you run it again
                                            with the same answers.
  repos [list] [--json] [--scan <dir>]...   list APM repositories on this machine from the registry and optional scan roots
  repos prune [--dry-run] [--json]          remove the registry entries whose checkout path does not exist; keeps every
                                            entry that exists (a non-git folder, a checkout with no APM config)
  mcp list [--json] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe]
                                            inventory MCP servers across APM repositories and providers with auth state
  mcp auth [--expired-only] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe] [--dry-run]
                                            run each provider's login for every MCP server that needs it, once per
                                            shared server; exits 1 when anything failed or needs a manual login
  model [<issue>|<role>] [--provider <name>] [--effort <level>] [--json]
  model --light      (JSON: each provider's light tier as Paseo provider, model and thinking)
                                            the model to start an agent with: for an issue (its implementer) or
                                            a role (verifier, reviewer, planner, setup); "(default)" when none.
                                            Without an argument, the tiers, efforts, permissionMode and roles.
                                            --json includes the resolved effort and permissionMode
  doctor [--json] [--offline]               check every requirement, including the engine's preflight (Paseo version,
                                            hook paths, compiled policies, engine health); exits 1 with a fix per
                                            failure
  test                                      run commands.test of the default branch in the checkout root, inside a
                                            host-wide test slot (engine.hostLoad.testSlots); prints one wait line
                                            while it waits; exits with the command's code. With an empty
                                            commands.test it prints the skip line, takes no slot and exits 0.
                                            With testContainer in the repository config it runs in a Linux
                                            container on a copy of the checkout; no runtime that answers falls
                                            back to the host with one warning line
  cleanup --orphans [--force] [--json]      list and remove what APM made here that no open issue, running run or
                                            live request claims (worktrees, branches, agents, Paseo workspaces and
                                            projects, run checkouts, request folders); keeps anything with
                                            uncommitted or unpushed work or a running agent, and exits 1 when it kept
                                            something; --force removes those too. Never touches a worktree APM did
                                            not create. Needs the engine's snapshot
  cleanup --session-tmp [--dry-run] [--json]  list and remove the temporary folders of ended provider sessions
                                            (muse-<12 hex> in the host temporary folder) that no live process uses and
                                            nothing changed in for 24 hours; --dry-run removes nothing
  permissions init <agy|claude|codex|codebuddy|muse> [--example]
                                            create an empty local permission profile, or one compiled from the
                                            implement policy (--example)
  permissions path <agy|claude|codex|codebuddy|muse>   locate this repository's local permission profile
  permissions policy [<role>] [--provider <name>] [--cwd <dir>] [--json]
                                            a role's permission policy (read, review, implement, supervisor)
                                            compiled for a provider: its capabilities, mode and the settings or
                                            sandbox arguments; without <role>, one line per role. Exit 1 on a problem
  permissions explain <role> '<command>' | <role> --tool <name> [--input <json>] [--provider <name>] [--cwd <dir>] [--json]
                                            what the broker would do with a request, without running it: the
                                            decision, the tier and rule behind it, how it parses and which capability
  permissions rules [<role>] [--json]       the effective rules of a role (or of each role) in the order the broker
                                            checks them: decision, pattern, layer (tier0, grant, config, kit,
                                            capability, runtime), source and file
  permissions replay [--since <time|7d|12h>] [--json]
                                            the requests that waited for you (the event log) again under today's rules
                                            and grants, each in its run's recorded worktree: what is now allowed,
                                            denied, or would still ask; requests with no worktree are counted apart
  permissions replay --match <pattern> [--role <role|*>] [--decision allow|ask|deny] [--scope local|repo]
                     [--since <time|7d|12h>] [--json]
                                            how many of those requests a new entry would match (every request, not only
                                            the ones that waited), judged with the broker's own matchers
  permissions match --role <role|*> --pattern <glob> [--decision allow|ask|deny] [--run <id> --request <id>] [--json]
                                            count distinct requests in 7 days and check an optional pending request
  permissions ls [--json]                   permission grants ("always allow"), applied under every profile
  permissions grant --role <role|*> --pattern <glob> [--for <dur>|--until <time>] [--reason <text>]
                                            record a grant
  permissions revoke <id>                   remove a grant
  permissions entry add --role <role|*> --match <pattern> --decision allow|ask|deny [--scope local|repo]
                    [--for <dur>|--until <time>] [--reason <text>] [--provider <name>] [--json]
                                            add an allow, ask or deny entry (default scope local: permissions.yml)
  permissions entry list [--all] [--json]   the entries of every source with stable IDs (--all: also expired ones)
  permissions entry edit <id> [--match <pattern>] [--decision <d>] [--for <dur>|--until <time>|--no-until]
                    [--reason <text>|--no-reason] [--json]
                                            change one entry (the role and the scope stay)
  permissions entry remove|rm <id> [--json] remove one entry from the file it lives in
  permissions run <claude|codex|codebuddy|muse> -- <native arguments...>
                                            launch that provider with this repository's local profile
  skills install|update|uninstall|list --provider <name> [--scope user|project] [--force]
  labels sync [--prune] [--dry-run]         make GitHub labels match the config
  labels check [--json]                     labels and every issue against the rules
  request check [--file <path|->] [--title <t>] [--body <b> | --body-file <path|->] [--type <t>] [--state <s>] [--label <l>]... [--upstream [--no-env]] [--json]
                                            validate an intake draft against the repository config (--upstream: the
                                            config of apm-flow's own repository); exits 1 on errors. Only Triage or
                                            Backlog, priority and area labels pass. A draft may name "mode"
                                            (Design or Explore) when the user asks. A draft with "items"
                                            (key, title, body, type?, size?, mode?, dependsOn) is an epic draft
  request file [--file <path|->] [--title <t>] [--body <b> | --body-file <path|->] [--type <t>] [--state <s>] [--label <l>]... [--request-id <id>] [--since <ISO>] [--upstream [--no-env]] [--json]
                                            validate, create the intake issue once (a retry with the same
                                            --request-id finds it by its marker), read it back; exits 1 on any
                                            error or difference and prints the recovery actions. --upstream files on
                                            apm-flow's own repository (APM_FEEDBACK_REPO for forks) with the version
                                            facts (not with --no-env); a readback difference is a note, exit 0. An epic
                                            draft files the epic and each item, and reads each back
  request verify <n> [--file <path|->] [--type <t>] [--state <s>] [--priority <p>] [--parent <n>] [--milestone <m>] [--project <p>]... [--depends-on <n>]... [--json]
                                            read issue #<n> back from GitHub and report differences between requested
                                            and observed metadata; exits 1 on any difference
  schedule install|uninstall <job...>       ${SCHEDULE_JOBS.join(", ")} (launchd on macOS, systemd on Linux)
  schedule print <job> [--format launchd|systemd|cron]
  hooks install|uninstall|status --provider claude [--scope user|project]
                                            the optional supervisor guard (providers with PreToolUse hooks)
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
                                            the provider's local settings file (env.PATH)
  identity run -- <command...>              run any agent CLI with the gh/git wrapper first on PATH and APM_IDENTITY=app
  identity path|token [--optional]          the GitHub App wrapper dir, or a token (identity: app)
  identity facts [--slug <app>]             the GitHub App's public facts as JSON (default: this repository's App)
  identity check [--json] [--offline]       who agents write to GitHub as: the identity checks of doctor alone;
                                            exit 1 on a failure
  memory prune [--out <file>|--apply <file>]  preview changes, save a proposal or approve it once
  memory path|check                         the verifier memory file, and its size and sections
  memory add --section <${Object.keys(SECTIONS).join("|")}> [--] "<entry>"
  memory collect --pr <n>|--issue <n>       add the lessons a verifier proposed in its latest apm:report comment

Work
  status [--json] [--fast]                  what needs whom; exit 1 when the maintainer is needed. Reads the engine's
                                            GitHub snapshot while it is under 2 minutes old, the run registry (live
                                            runs, and runs lost, failed or ended without a report), runtime pauses
                                            and holds, and open decision requests
  pool                                      Ready issues not deferred, then ranked Backlog candidates when
                                            capacity and quota (Paseo usage) allow
  promote <issue> [--provider <name>]       move a Backlog candidate to Ready with an apm:promoted
                                            comment (--provider picks the comment prefix)
  hold <issue|pr> --reason <text> [--for <dur>|--until <time>]
                                            keep the engine from starting work on an issue or PR (a runtime hold entry)
  hold release <issue|pr>                   remove its hold
  hold ls|list [--json]                     active holds
  work pause <issue> [--reason <text>] [--wait-for <issue>[,...]]
                                            stop every run on an issue and its PR at the engine's next tick (workspace and
                                            branch kept, nothing restarts it); the issue is Blocked with an apm:paused comment.
                                            With --wait-for, the engine resumes it once every named issue is closed as completed
  work resume <issue>                       continue it in the same workspace and branch (maintainer only; the supervisor never)
  work close <issue> --reason <text>        close it for good (maintainer only): stop its runs, close the PR and delete its
                                            branch, remove the worktree and workspace, close the issue as not planned
  work handback <issue|pr> [--agent <id> | --no-agent] [--anyway] [--check [--json]]
                                            give manual work back to APM (maintainer or their own session; no role): checks the
                                            agent (--agent, or the calling session itself), the PR body's evidence (--anyway
                                            goes on without it) and the state, then records the request; the engine binds the
                                            agent, re-verifies a failed head, sets PendingReview and removes Manual. --check
                                            writes nothing; with --json it prints { ok, agent, missing, state, actions, suggestions }
  supervisor mode [idle|copilot|autopilot] [--authorize | --bind-claim] [--json]  show (no mode given; an agent session may) or switch the supervisor's mode, in force at once (no restart, no tick wait).
                                            --bind-claim (autopilot only) binds the chat with the fresh "supervisor claim" as the
                                            autopilot agent; refused with no fresh claim, for a claim of an engine-created agent, or from an agent session:
                                            idle: no agent, no event, no cost; copilot: it recommends, on the decision card,
                                            in the report language, and acts on nothing; autopilot: it acts unattended,
                                            approves qualified PRs, pauses itself when quota runs out
  supervisor approve <pr> --head <sha> [--reason <text>]
                                            autopilot only: approve a qualified PR head through your gh account, after
                                            live CI and verifier checks
  supervisor allow --role <worker> [--for <dur>] [--reason <text>]
                                            autopilot only: allow worktree-scoped worker permissions (at most 6 hours)
  supervisor answer <run> <request> allow|deny|ask --reason <text>
                                            autopilot only: answer one waiting worker permission request once; ask
                                            leaves it pending and shows the reason on the board
  supervisor grant <run> --pattern <command> --reason <text>
                                            propose to the maintainer that one active run may run one command without
                                            asking again; a card for the maintainer opens, and only their answer binds
  supervisor start [--force]                one command to start a supervisor session: claim (only supervisor-session.json changes;
                                            refused while another supervisor is online unless --force; the same Paseo
                                            session resumes its claim), then print the
                                            effective profile, active rules, open decisions, live runs, preflight and a
                                            one-screen summary from the engine's snapshot
  supervisor checkpoint                     before ending a turn: exit 1 while a decision request is unanswered
  supervisor claim [--id <yours>] [--force] | release <id> | status
                                            refresh (--id), take or release the claim; status names the holder, mode and
                                            the supervisor agent the engine briefs
  supervisor say --now <text> --stuck <text> --needs <text>
                                            the supervisor's status for the maintainer, in plain words: what runs, what
                                            is stuck and why, what the maintainer needs to do (the board's APM panel)
  supervisor ack <id...> [--reason <text>] [--skip-approval <reason>]
                                            record that a briefed event is handled; the engine never briefs an acked
                                            event again (an unknown or acked id is no error). A verified review whose
                                            brief says approvedOnHead false is refused (nothing acked) unless live
                                            reviews confirm a maintainer approval on the same PR and head, or
                                            --skip-approval gives a reason; run supervisor approve for it first,
                                            and use --skip-approval only when the live check cannot confirm it
  supervisor defect <issue> --title <text>  record a process-defect issue the supervisor filed (the summary counts an issue once)
  supervisor summary [--json] [--since <iso>]
                                            the supervisor's work since then (default 1d): swaps, permissions, code, defects
  supervisor dead-letters [--json]          the supervisor events nobody acked within the delivery window, newest first
  supervisor watch [--json]            what the engine sees now: stalls, slow turns, quota waits, idle work,
                                            unanswered decisions, red CI with no turn, no-report rates, merges
  merge <pr> [--paseo] [--json]             merge an approved PR the way the engine does: only when a maintainer
                                            approved its head, no verifier Fail is on it and its checks are green;
                                            then the cleanup (branch, issue, labels, memory, the merged event; with
                                            --paseo the issue's agents are archived too; without it the engine
                                            host archives them once the issue is closed). Exit 3 when not ready
  say <issue|pr> <text> [--by <label>]      relay a maintainer instruction to the issue's implementer through the
                                            engine (supervisor or maintainer only; not "supervisor say", the status)
  start <role> <n> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <level>]
        [--force] [--json]
                                            ask the engine to start a run: queues the job, which the engine admits
                                            and starts on its next tick (it starts no process itself). <n> is the
                                            issue for implementer and planner, the PR for verifier;
                                            an implementer with --pr is a revise. A bound implementer keeps its
                                            pinned provider. A maintainer's --provider that differs re-pins the
                                            issue first, or refuses with exit 1. An agent's --provider that
                                            differs queues nothing and names engine handoff
  admit --role <role> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <level>]
        [--force] [--continue] [--json] [--dry-run]
                                            every gate a run would pass before it starts (runtime pauses, holds and
                                            deferrals, one run per target, capacity per role, dependencies, the
                                            plan gate for a new implementer, provider policy), in one place, and the provider, model, thinking and permission
                                            it would get; starts nothing. For a bound implementer it judges the job
                                            that start queues (the pin, or a re-pin). Exit 0 admitted, 3 refused
  decide <id> <option> [--note <text>] [--by <login>] [--on <signal>[:<n>]] [--pattern <pattern>]
                                            answer an engine decision request (stalled: the supervisor or the
                                            maintainer; implementer-handoff, quota-handoff: the maintainer only);
                                            --on, for an option that can wait, waits for a signal: main-green,
                                            issue-closed:<n>, pr-merged:<n>, pr-closed:<n> or pr-ci-finished:<n>;
                                            --pattern, only with allow on a rule-gap card, edits the local allow
                                            pattern (it must cover the shape of the card)
  decide recommend <id> <option> --why <text>
                                            store the supervisor's recommendation on an open decision (shown in the
                                            brief and on the board; it answers nothing)
  decide list [--all] [--json] [--range]    open decision requests (--all: answered ones too; --range with --all --json: { range, decisions })
  decide show <id> [--json]                 one decision, open or answered, with its options and answer
  engine broker --paseo [--agent <id>] [--json]
                                            answer pending permission requests from local state alone (no GitHub
                                            call); the board's plugin runs it after each permission request
  engine non-blocking [--on|--off] [--wait <duration|minutes>] [--by <who>] [--json]
                                            show or set non-blocking mode and its wait (runtime override of
                                            dispatch.nonBlocking)
  engine tick [--no-refresh] [--snapshot-max-age <sec>] [--paseo] [--json]
                                            one engine pass: refresh the GitHub snapshot (one GraphQL query; skipped
                                            when --no-refresh is set or --snapshot-max-age <sec> finds a fresh cached
                                            snapshot.json; the engine host's mode in APM_SNAPSHOT_MODE replaces
                                            --snapshot-max-age with the idle back-off), reconcile runs, collect and publish reports (bot identity),
                                            route, start admitted work (including a verifier for a PendingReview PR
                                            without one), queue signals and write engine.json. Only with --paseo (the
                                            board's engine host) does it start Paseo agents; without it admitted work
                                            becomes a ready signal
  engine quiesce [--for <dur>] [--reason <text>] [--wait [--timeout <dur>]] | --off
                                            hot update's quiet window: until the marker expires (--for, default 15m) or
                                            --off, no tick of any repository on this machine runs a step (the permission
                                            broker still answers). --wait returns once no tick holds a lease, exit 1 and
                                            no marker at --timeout (default 10m). Maintainer only
  engine project                            make the Paseo project for the engine's planner, reviewer and verifier checkouts
                                            (<repo>/agents) if it is missing; setup runs it
  engine status [--json]                    engine health, snapshot age with its limit and reason, runs by state,
                                            queue, signals, decisions
  engine rebuild-line                      rebuild the activity projection from persisted runs and events
  engine runs [--all] [--state <s,...>] [--json] [--range]
                                            the run registry: live runs and those needing attention (--all: every
                                            run; --range with --all --json: { range, runs }; --state: only runs in
                                            those states; --rows [--since <ISO|24h>] [--before <run>] [--limit <n>]:
                                            one page of the runs the panel leaves out; ignores --all and --state;
                                            --rows --attention [--before <run>] [--limit <n>]: one page of the
                                            attention rows only, from the live run set, same order)
  engine asks [--json]                      pending permission requests of every run and of the supervisor
  engine serve --stdio                      one read-only worker for the board's poll reads: JSON requests {id, op, args}
                                            on stdin, one JSON reply per line on stdout (ops: hello, panel-live,
                                            merge-queue, runs, config-view, config-page, permission-view, and one panel-<part> op for each part of
                                            the live panel: status, inbox, runs, runtime, sidebar)
  engine signals [--all] [--json]           pending signals in the durable queue (--all: acked ones too)
  engine panel [--live [--part <name>]]   the board's status panel as JSON: health, supervisor, preflight, profile,
                                            runtime, what waits on the maintainer, runs, capacity, providers;
                                            --live: the live panel from the indexed runs plus the card facts, with
                                            no run history read (history fields carry the live count, cursor null);
                                            --part: only one part of the live panel (status, inbox, runs, runtime
                                            or sidebar), as the board's subscriptions read it
  engine merge-queue [--json]               the Merge Queue from the local record alone (no GitHub,
                                            no run registry): the queue view that status and the panel carry; JSON
                                            null without a record
  engine run <id> [--json]                one run and its events
  engine line --brief --issue <n>           the life of one item as one ordered JSON list: its runs with their waits,
                                            the events between runs, the round of each entry and the time per role
  engine cancel <run> | retry <run> [--by <login>]
                                            cancel a live run (its agent is archived) or queue the next attempt of
                                            a failed, lost, no_report or cancelled run
  engine handoff <run> [--to <provider>] [--json] [--by <login>]
                                            hand a run waiting for quota to another provider of the profile (default:
                                            the first with quota); an implementer's issue is re-pinned there
  engine handoff --issue <n> | --from <provider> | --job <queue key> | --pr <n> [--to <provider>] [--yes] [--json] [--by <login>]
                                            list the issues pinned to a provider that cannot take work, and the
                                            queued jobs fixed to one (--issue also lists them), and why; with --yes,
                                            re-pin them to another provider of the profile
  engine permission <run|supervisor> <request> deny|once|always|answer [--note <text>] [--answers '<json>'] [--draft '<json>'] [--shown '<json>'] [--by <login>]
                                            always: [--pattern <glob>] [--decision allow|ask|deny] [--role <role|*>] [--scope local|repo]
                                            always saves a grant without these flags, or an entry with them.
                                            ask approves once, deny refuses the request. --note gives the reason of a deny
  engine ack <key>... [--by <who>]          ack queued signals
  pr-assets push <pr> <file...> [--agent <name>]
                                            put image files (png, jpg, gif, webp, svg) from inside the worktree on
                                            assetBranch (default pr-assets) under pr-<pr>/ and print the URLs that render
                                            inline in the PR description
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
  epic park <n> [--json]                    maintainer only: add the label Epic:Parked to an open epic (no new work
                                            starts on its items); a repeat call changes nothing (exit 0). Errors:
                                            not a number, closed, no Epic label, caller not a maintainer, no
                                            Epic:Parked label in the repository (run labels sync)
  epic release <n> [--json]                 maintainer only: remove the label Epic:Parked; same checks and errors
  ci <pr> [--timeout <minutes>] [--head <sha>] [--json]
                                            wait for CI on the PR's head commit (default 30 min); exit 0 pass or
                                            no CI (seen after 3 min), 1 failed, 3 still running. For maintainers;
                                            in-flow agents read gh pr checks instead. Run in the PR branch's
                                            checkout, it first waits until the PR's head is your HEAD (or --head)
  audit [--dry-run] [--fix]                tick tracker checklists, report label problems, sync Status (writes need --fix)
  report [--force] [--dry-run]              notify when what needs the maintainer changed, or the engine stalled
  notify log [--json]                       the notification log, newest first: time, channel, event, repository, issue or PR, text
  notify emit <event> [--vars <json>] [--ref issue:<n>|pr:<n>] [--key <k>] [--json]
                                            record one catalog notification, print its channel; the caller delivers a push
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
  quota restored <provider> [--by <name>] [--json]
                                            check quota after an account change and restart waiting work on fresh agents
  quota set [--enabled true|false] [--pause <1-100>] [--backlog <1-100>] [--provider <name>]
                                            update quota settings in your active local profile
  corrections <pr>                          check the PR body's Corrections and Reviewer findings tables: every row names
  corrections --body-file <f> [--base <ref>]  a check (lint, type, test, doctor, api) or \`none: <reason>\`; exit 1
                                            with the problems listed. A Reviewer findings row with a \`test:\` check also
                                            needs "failed before the fix" or "argued from the diff" in the Fixed in /
                                            why not cell or after the path. The second form reads a draft body from <f>
                                            and the changed files from the local diff against <ref>
                                            Both forms require one Corrections row per Blocking item in all trusted
                                            verifier fails (at least one per fail). From must contain "verifier".
                                            The draft uses the current branch's PR, if any.
  artifacts <pr>                            list each \`verification\` entry of the base config whose paths match the
  artifacts --body-file <f> [--base <ref>]  diff and whose \`Verification: <name>\` PR body section is missing or
  [--design]                                empty, and each path-scoped check whose paths match the diff and whose
                                            command the body does not name, each AC row that says partial, not
                                            met or skipped with no Deviations entry for its id, and each plan AC
                                            with no row; exit 1 with the list, \`ok\`
                                            otherwise. The second form reads a
                                            draft body from <f> and the diff against <ref>. Both artifacts and
                                            work handback check a supplied \`Capture:\` line. Only
                                            --design checks \`Prototype:\` lines; other checks ignore them.
                                            --design requires at least one of these lines.
  skills check <pr> [--json]                the writing and design skills the PR requires, the ones its issue's
                                            implementer runs loaded, and the missing ones, each with a reason
  review plan [--base <ref>] [--json]       split the change into review slices, each with a provider and tool
  agy-settings --role <role> [--cwd <dir>]  write the agy permission rules for a role's headless run in <dir>
                                            (default: here): the kit's rules plus .github/apm/agy-settings.json's
                                            additions; print the file to pass as agy --settings <file>
  state                                     print this repository's state directory
  state export                              print every state record kind and the runtime entries as one JSON document
  eva --json --since <ISO> --until <ISO> --previous-since <ISO> [--max-elapsed-ms <n>]
                                            read only: counts, rates, medians and p90 of review outcomes, CI
                                            recovery, quality, intervention and failure ranking for [since, until)
                                            and the change against [previous-since, since), as JSON from the
                                            state directory. It writes no file. It prints no path, symbol, run ID or
                                            command text. Each value is an ISO instant with a zone. A read that
                                            reaches a limit prints complete: false and the reason. Exit 2 when a
                                            bound is missing or the order is wrong
  stats [--since <7d|12h|date|yesterday|all|ISO> [--until <ISO>] [--previous-since <ISO>]] [--by role|issue|provider|model|run] [--quality [--limit <n>]] [--flow] [--tabs] [--slow-rpc [--method <prefix>]] [--json]
                                            runs, active time, tokens and an API-equivalent cost per agent role
                                            (default --since 30d --by role), read from the Claude Code and Codex
                                            transcripts on this machine; nothing is recorded. --json lists every run.
                                            --quality adds the inner-loop metrics read from GitHub (reverts, hotfixes,
                                            escaped bugs, corrections and their checks, verifier fail reasons)
                                            --flow instead reports, from the run registry only, implementer turns
                                            per PR by kind, first handover to first verifier start (p50, p90) and the
                                            share of handovers no verifier ran on
                                            --tabs instead prints the board's tab open log (state directory, no GitHub):
                                            p50 and p90 of the total time per tab, and the cold, warm, kept and live
                                            counts (default --since 14d)
                                            --slow-rpc instead reads ws_slow_request lines from Paseo's daemon log
                                            in-process (default --since 7d) and prints only time, method and duration
                                            ms. --method <prefix> keeps matching methods
                                            --since yesterday reports the previous full calendar day in
                                            config.report.timeZone (host zone when unset) as [since, until).
                                            --json adds until (ISO for yesterday, else null). --flow, --tabs,
                                            --slow-rpc and --quality reject --since yesterday with exit 2
                                            --since <ISO> --until <ISO> [--previous-since <ISO>] set explicit bounds:
                                            [since, until) is the window, [previous-since, since) the comparison
                                            window. Each value is an ISO instant with a zone. --until defaults to
                                            now, --previous-since to since - (until - since). --json adds
                                            delivery.days, one row per calendar day of config.report.timeZone.
                                            Exit 2 when until <= since, previous-since >= since, since is not an
                                            ISO instant, or --flow, --tabs, --slow-rpc, --quality or
                                            --since yesterday is also given

Maintenance
  lint                                      lint the kit's own skills and agents
  version [--root]                          print the version; --root prints the kit's package root (<kit> in skills)`;

// The HELP lines for one command, with their continuation lines.
export function usage(cmd) {
  const lines = HELP.split("\n");
  const out = [];
  lines.forEach((l, i) => {
    if (l !== `  ${cmd}` && !l.startsWith(`  ${cmd} `)) return;
    out.push(l);
    for (let j = i + 1; /^ {6,}\S/.test(lines[j] || ""); j++) out.push(lines[j]);
  });
  return out.length ? `Usage:\n${out.join("\n")}` : HELP;
}

