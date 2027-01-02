// The launcher: what an admitted job runs with. It builds the role's prompt (with the report contract),
// chooses the worktree and the title; launch.mjs launch() hands that to the backend's create(). And
// `apm-flow start`: a maintainer's request, written to the engine's job queue; the engine admits and starts it on its
// next tick, so every start goes through admit() and this launcher.
import fs from "node:fs";
import path from "node:path";
import { reservedLoopbackPorts } from "../../../shared/config-schema.mjs";
import { shortSha } from "../../../shared/helpers.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { KIT_ROOT, docSkillFor } from "../config.mjs";
import { parseTarget } from "../providers.mjs";
import { providerFor } from "../providers/index.mjs";
import { branchFor, isMaintainer } from "../protocol.mjs";
import { allDecisions } from "./decisions.mjs";
import { ALLOWS_ROLES, ALLOWS_RUN, FINDING_RESULT_STATUSES, OPTION_IDS, OPTION_ROLES, reportSchema, ROUTES, SAME_AS_ROLES, SUBSCRIBE_ROLES } from "../report.mjs";
import { jobProblems } from "./admit.mjs";
import { workspaceTitle } from "./backend.mjs";
import { outboxRel } from "./delivery.mjs";
import { guidanceDeltaLines, guidanceHash, guidanceLines } from "./guidance-rule.mjs";
import { languageRule, reportTimeZone, timeZoneRule } from "./language-rule.mjs";
import { experimentVersion, hashText, PREFLIGHT_LINES, rulesIncluded } from "../handover-experiment.mjs";
import { COMMIT, VERSION } from "../skills.mjs";
import { handoverRange, readBinding, turnText } from "./implementers.mjs";
import { readReview, reviewSummary } from "./reviews.mjs";
import { listRuns, readRun } from "./runs.mjs";
import { issueNeedsBrowser, issueTouchesUi } from "../plan.mjs";
import { FOLLOW_UP_FENCE, FOLLOW_UP_SCHEMA, FOLLOW_UP_STATUSES, REPORT_LIMITS as L, getFollowUp } from "./follow-ups.mjs";
import { DEFAULT_DOC_PATHS, skillHints, skillsOf } from "../skill-check.mjs";
import { selfReviewSkill } from "../skill-names.mjs";
import { SIGNALS } from "./subscription.mjs";
import { readSnapshot } from "./snapshot.mjs";
import { enqueueJobs } from "./queue.mjs";
import { readQueue } from "./store.mjs";
import { agentProject } from "./agent-projects.mjs";
import { ensureCheckout } from "./checkouts.mjs";
import { branchOrGuess, originHead } from "../default-branch.mjs";
import { filesState } from "./state/index.mjs";
import { defaultGit, findIssueWorktree, reuseText, worktreeLeftovers } from "./worktrees.mjs";

// The roles `apm-flow start` can ask for, and what its <n> names for each. Only roles with a report envelope (ROUTES):
// the engine could not collect any other role's report.
export const START_ROLES = ["implementer", "planner", "verifier", "reviewer"];
const ON_PR = ["verifier", "reviewer"];

const usage = (message) => Object.assign(new Error(message), { code: "USAGE" });
const target = (job) => (job.pr ? `PR #${job.pr}${job.issue ? ` (issue #${job.issue})` : ""}` : `issue #${job.issue}`);
export const describeJob = (job) => `${job.role}${job.phase && job.phase !== "implement" ? ` (${job.phase})` : ""} for ${target(job)}${job.provider ? ` on ${job.provider}` : ""}`;

// The issue an agent PR belongs to, from its branch (`<branchPrefix><n>`) in the snapshot.
export function issueOfPr(snap, pr, branchPrefix = "agent/issue-") {
  const head = snap?.prs?.find((p) => p.number === pr)?.headRefName ?? "";
  const n = head.startsWith(branchPrefix) ? Number(head.slice(branchPrefix.length)) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

// `apm-flow start <role> <n>` -> the job. <n> is the issue for implementer and planner, the PR for the PR roles; an
// implementer with a PR is a revise. The cause carries the time, so each start is its own event: a repeated start is
// not dropped as already seen. Throws { code: "USAGE" }.
export function startJob({ role, target: n = null, issue = null, pr = null, phase = null, provider = null, model = null, effort = null, force = false, by = null, snapshot = null, branchPrefix = "agent/issue-", now = Date.now() }) {
  if (!START_ROLES.includes(role)) throw usage(`role is one of ${START_ROLES.join(", ")}`);
  if (n != null) {
    if (!/^#?\d+$/.test(String(n))) throw usage(`<n> is a number, not ${n}`);
    const num = Number(String(n).replace("#", ""));
    if (ON_PR.includes(role)) pr ??= num;
    else issue ??= num;
  }
  if (pr && !issue) issue = issueOfPr(snapshot, pr, branchPrefix);
  if (role === "implementer") phase ??= pr ? "revise" : "implement";
  if (role === "implementer" && !["implement", "revise"].includes(phase)) throw usage("an implementer's phase is implement or revise");
  if (phase === "revise" && !pr) throw usage("a revise needs --pr <n>");
  const job = { role, issue: issue ?? null, pr: pr ?? null, ...(phase ? { phase } : {}), provider, model, effort, force: Boolean(force), cause: `start${by ? `:${by}` : ""}@${new Date(now).toISOString()}` };
  const problems = jobProblems(job);
  if (problems.length) throw usage(problems.join("; "));
  return job;
}

// Queues the job for the engine. { added, job, queue }.
export function queueStart(dir, job, now = Date.now()) {
  const before = readQueue(dir).length;
  const queue = enqueueJobs(dir, [job], now);
  return { added: queue.length > before, job, queue: queue.length };
}

// The worktree the implementer runs in, in the backend's terms (Paseo's agents.create `worktree`). One worktree per
// issue, keyed by `key`: the backend reuses the live workspace of an earlier run with that key, so every turn of the
// issue's implementer shares it. The other roles never use it: each reads in its own detached checkout (checkouts.mjs).
//   a PR:                     { mode: "checkout-pr", prNumber }
//   the issue branch exists:  { mode: "checkout-branch", branch }
//   otherwise:                { mode: "branch-off", newBranch }   (a new implementation)
//   a worktree already holds the issue branch: { mode: "existing", path, branch }: the session starts in that folder and
//     no checkout is requested (first, whatever the PR). The primary checkout holding it returns { key, blocked }: no agent
//     starts there.
export function worktreeFor(job, config, { branchExists = () => false, findWorktree = () => null } = {}) {
  const key = job.issue ? `issue-${job.issue}` : `pr-${job.pr}`;
  const held = job.role === "implementer" && job.issue ? findWorktree(job.issue) : null;
  if (held?.kind === "linked") return { key, spec: { mode: "existing", path: held.path, branch: held.branch } };
  if (held?.kind === "primary") return { key, spec: null, blocked: `branch ${held.branch} is checked out in the primary checkout, so no agent starts there. Switch the primary checkout to another branch (for example the default branch), then answer Retry.` };
  if (job.pr) return { key, spec: { mode: "checkout-pr", prNumber: job.pr } };
  const branch = branchFor(config.branchPrefix, job.issue);
  return { key, spec: branchExists(branch) ? { mode: "checkout-branch", branch } : { mode: "branch-off", newBranch: branch } };
}

// Whether the branch exists here or on origin (git in the primary checkout).
export function gitBranchExists(root) {
  return (branch) => {
    const git = (...args) => defaultGit(root, ...args).trim();
    try {
      if (git("branch", "--list", branch)) return true;
      return Boolean(git("ls-remote", "--heads", "origin", branch));
    } catch {
      return false;
    }
  };
}

// The files a PR changes: git diff base...head in the detached checkout.
export function gitChangedFiles(cwd, base, head) {
  const out = defaultGit(cwd, "diff", "--name-only", `${base}...${head}`);
  return out.split("\n").filter(Boolean);
}

// The verifier's fixed rules: the body of agents/apm-verifier.md, without its front matter.
export function verifierRules(file = path.join(KIT_ROOT, "..", "agents", "apm-verifier.md")) {
  try {
    return fs.readFileSync(file, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  } catch {
    return "You are the verifier for one pull request. Read only: no edits, commits, pushes, GitHub comments or label changes.";
  }
}

// The handover evidence rules the implementer prompt carries: the body of the reference file. A partial kit install that
// lacks the file gets one short line, so the launch does not crash.
export function handoverRules(file = path.join(KIT_ROOT, "..", "skills", "apm-work-issue", "references", "handover-evidence.md")) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return "Handover evidence rules: name each cited test case in a Reviewer findings row and write `failed before the fix` or `argued from the diff`. Run `apm-flow corrections --body-file .apm/tmp/<body>.md` before each handover.";
  }
}

// What the job's role does, in the prompt's first lines.
function task(job, config) {
  const lines = taskLines(job, config);
  // A resumed run (a subscription that held, engine/waits.mjs) is told why, and when it may subscribe again.
  return SUBSCRIBE_ROLES.includes(job.role) ? [...lines, "", ...(job.note ? [`Resumed: ${job.note}`] : []), "If you cannot finish until something else happens (a PR merges, an issue closes, main turns green, a PR's checks finish), report `failed` with a top-level `subscribe` { signal, target }: the engine runs this role again when it holds."] : lines;
}

function taskLines(job, config) {
  const branch = job.issue ? branchFor(config.branchPrefix, job.issue) : null;
  switch (job.role) {
    case "implementer": {
      // Every turn but the first implementation is the skill's revise phase; the turn section says what to handle.
      const phase = job.turn?.kind ?? job.phase ?? "implement";
      const reviewerFindings = phase === "review-fix" || job.turn?.events?.some((event) => event.kind === "review-fix");
      return [
        `Use the apm-work-issue skill and run its "${(job.phase ?? "implement") === "implement" ? "implement" : "revise"}" phase for ${target(job)}.`,
        `You are in this issue's worktree${branch ? ` on branch ${job.heldBranch ?? branch}` : ""}. Do not switch the branch of the primary checkout.`,
        ...(job.turn ? ["", ...turnText(job.turn)] : []),
        ...(job.openAsks?.length ? ["", ...sameAsLines(job.openAsks)] : []),
        ...kitVersionLines(job.kitVersionChange),
        ...browserEscalationLines(job.provider, job.browser === true),
        ...skillLines(job.skillHints, phase === "implement" || job.skillHints?.isDesign),
        ...loopbackLines(config),
        ...(job.handoverPreflight && (phase === "implement" || reviewerFindings) ? PREFLIGHT_LINES(reviewerFindings, { skills: config.skillPreflight === true, selfReview: config.selfReview?.enabled === true, skill: selfReviewSkill(config) }) : []),
        // Every phase gets the rules, except a control-arm issue of the handover rules experiment (`handoverRules: false`).
        ...(job.handoverRules === false ? [] : ["", handoverRules()]),
      ];
    }
    case "verifier": {
      const expected = job.verify?.head ?? null;
      return [
        verifierRules(),
        "",
        expected
          ? `Verify ${target(job)} at expected commit \`${expected}\`. The engine prepared this detached checkout for you. Stay read-only: do not fetch, switch commits, or write files. Check \`git rev-parse HEAD\` against \`${expected}\` and the live PR head from \`gh pr view ${job.pr} --json headRefOid\`; if either disagrees, stop and return a \`failed\` report naming the head mismatch.`
          : `Verify ${target(job)}. The engine prepared this detached checkout for you. Stay read-only: do not fetch, switch commits, or write files. Check \`git rev-parse HEAD\` against the live PR head from \`gh pr view ${job.pr} --json headRefOid\`; if they disagree, stop and return a \`failed\` report naming the head mismatch.`,
        ...verifyFacts(job.verify, config),
      ];
    }
    case "planner":
      return [
        `Use the apm-plan-issue skill to plan issue #${job.issue}: read the issue, every maintainer comment and the code it touches, then end with the plan (goal, scope, non-goals, files and interfaces, risks, the acceptance criteria and the review requirement, closed by one \`\`\`apm-plan block) followed by your report.`,
        ...(job.issueType === "Bug" ? ["This is a Bug issue: the plan's apm-plan block must carry `check`, the deterministic check that would have caught the bug (`<lint|type|test|doctor|api>: …`) or `none: <reason>`."] : []),
        "You are in your own checkout of the default branch, not the issue's worktree. Read only: change no code, start no worker. The engine posts your plan on the issue and sets its Size label. For a split, list each child in apm-plan.children. Never create child issues manually. Only the engine files split children. It uses only apm-plan.children when it publishes the plan.",
        // A provider that enforces an outputSchema can send only the bare JSON report as its final message, so the plan goes through the outbox.
        ...(providerFor(parseTarget(job.provider ?? "").provider)?.outputSchema === true ? [`Your final message is only the bare JSON report, so it cannot hold the plan. Write the whole report first, the plan with its \`\`\`apm-plan block and then the \`\`\`apm-report block, to the outbox file that your report section names. Then send the bare JSON report as your final message.`] : []),
      ];
    case "reviewer": {
      const r = job.review ?? {};
      return [
        `You are an independent reviewer of ${target(job)}. Your focus: ${r.focus ?? "the whole change"}${r.paths?.length ? ` (files: ${r.paths.join(", ")}, and the code they call)` : ""}.`,
        `Review head ${r.head ?? "the PR's current head"} exactly: \`git fetch origin\`, then check out that commit in this checkout (detached; it is your own, not the issue's worktree). Read the issue's plan (\`<!-- apm:plan -->\` on the issue) and the diff against the base.`,
        "Read only: no edits, commits, pushes, GitHub comments or labels; run no tests or builds. You see neither the implementer's self-review nor other reviewers; do not ask for them.",
        "Do not put a local home path, a token or a private machine detail in your report. Use repository-relative paths for files. The privacy guard checks your report when the engine receives it, and again before publication. If it finds private information, the engine sends you a message in the same session that names only the category. Then send the same report again with the private information removed. Do not review again.",
        "Check three rules, only when their trigger is in the change. Rule 1: a PR that adds or changes a guard that pauses, holds or limits work on a measured host or runtime reading (load, memory, quota, rate) needs a test with readings that match real work on a normal host, a test that shows the guard lifts by itself, and the source of the realistic values in the PR body. A fixed cap or a mutex is no trigger. Rule 2: a measured time or speed-up given as evidence, in the diff (a report file too) or in the PR body (`gh pr view <pr> --json body`), must name the host load and the number of runs, and a before and after comparison must use the same load. A set value, such as a timeout or an interval, is no trigger. Rule 4: a diff that changes an existing config key, state layout, CLI flag, marker or skill contract must keep the old form working with a warning that names the migration, a test with the old input, and a record of the break in the PR body. A form that the kit cannot read safely may instead fail closed with the reason and the fix. A missing item is a finding.",
        "Report findings only: each with file, line (or null), a concrete scenario that goes wrong, and the smallest suggestion. Do not rank them, do not say whether they must be fixed, no style nits. The implementer addresses every finding, so report only what holds up when you read the code.",
        "You can find a new problem that is not part of this PR or its plan. Do not fix it and do not drop it. Search for a duplicate with `gh issue list --search`. Run `apm-flow request check` and then `apm-flow request file` with the draft inline: `--title`, `--body`, `--type` and `--state Triage`. Write no draft file. Put `--title` and `--body` in single quotes. Set no size, mode or other state label. The engine holds the filing for the maintainer and answers at once. Continue your review. The engine files the issue after the maintainer approves. Do not run `apm-flow request file` again for this draft. A decline is not a failure. Name the held filing in your report text, not as a finding.",
        `Report \`reviewed\` with \`head\` (the full SHA you reviewed), \`focus\` and \`findings\` (empty when you found nothing); \`failed\` only when you could not review at all.`,
      ];
    }
    case "follow-up": {
      // The last report in one line. A v2 report adds what waited on the maintainer; an old entry (no `v`) has the v1 fields.
      const lastReportLine = (r) => `Last report (${r.at}): status ${r.status}; ${r.summary}${r.needsYou?.length ? `; needs you: ${r.needsYou.map((n) => n.reason).join(" / ")}` : ""}${r.action ? `; action: ${r.action}` : ""}`;
      // The role brief: the only skill it names is the writing skill for report.language. job.followUpRecord is the record the launcher read.
      const now = job.now ?? new Date();
      const zone = reportTimeZone(config);
      const clock = new Intl.DateTimeFormat("en-GB", {
        timeZone: zone, dateStyle: "short", timeStyle: "short", hourCycle: "h23",
      });
      const offset = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "longOffset" })
        .formatToParts(now).find((part) => part.type === "timeZoneName").value.slice(3) || "+00:00";
      const timeRule = `Maintainer time zone (\`report.timeZone\`): ${zone} (UTC${offset}). Local time: ${clock.format(now)}. Use this zone for every day and time in the report. Include the end time for each partial day in the metric label.`;
      const f = job.followUpRecord ?? {};
      const last = f.reports?.at(-1);
      const missingProvider = parseTarget(job.provider ?? "").provider ? `"${parseTarget(job.provider).provider}"` : "the name of your provider";
      // The report is maintainer text: report.language, and the writing skill docSkills gives for it (base-tag fallback).
      const reportLanguage = config?.report?.language ?? "en";
      const writingSkill = docSkillFor(config?.docSkills, reportLanguage);
      return [
        `You are a read-only follow-up run. Answer the question of follow-up ${job.followUp}${f.title ? ` "${f.title}"` : ""} once, and report.`,
        `Question: ${f.question ?? "(the record has no question)"}`,
        `Subject: ${f.subject == null ? "none" : `issue or PR #${f.subject}`}`,
        ...(f.hints?.length ? ["Hints:", ...f.hints.map((h) => `- ${h}`)] : []),
        last ? lastReportLine(last) : "Last report: none, this is the first.",
        "You are in your own checkout of the default branch. Read only: write nothing to GitHub (no comment, label, review or issue), edit no file, run no `apm-flow request file`. Use `gh` and `git` to read. A refused write or edit is expected: do not list it in `missing`. If you run in plan mode, write no plan file: put the report in your final message.",
        timeRule,
        "If you find a new problem, put it in `action`. Do not file it yourself.",
        `Write every text field of the report in \`${reportLanguage}\` (\`report.language\`): it is maintainer text, not GitHub text. This includes \`summary\`, \`details\`, item titles and metric labels.${writingSkill ? ` Load the \`${writingSkill}\` skill by name before you write the report, and follow it (\`docSkills\` gives it for this language).` : ""}`,
        "The maintainer does not remember the work. Each report answers three things in plain words. Context: what this follow-up tracks and why it matters. Gap: the target or baseline, the current value, and what is wrong or still open. Fix: the next step, who takes it, and what it changes.",
        "Give each issue or PR with a few words that say what it is, never a bare number. Explain each internal code (a decision id, a rule name, a step label) or leave it out. Use no shorthand: write full phrases, not compressed strings of numbers.",
        `End your final message with one \`\`\`${FOLLOW_UP_FENCE} JSON block (see below), format v4. The maintainer reads it on a phone: keep each part short, but each part must read as a full statement.`,
        `Parts: \`summary\` is one headline of one line (no line break) and at most ${L.summary} characters: the conclusion. \`needsYou\` lists at most ${L.needsYou} things that wait on the maintainer, each with a \`reason\` and an \`action\` (at most ${L.reason} and ${L.action} characters) and a \`ref\` (\`{ kind: "issue" or "pr", number }\`, or null). The \`reason\` gives the gap and why it matters. The \`action\` gives the concrete step and what it changes.`,
        `\`items\` lists at most ${L.items} issues or PRs, each with \`ref\`, \`title\` (at most ${L.title}), \`stage\` (${L.stage}), \`blocker\` (${L.blocker}, or null) and \`next\` (${L.next}, or null when the item has no next step). Never use filler text for \`next\`. Write the \`title\` in the report language: say what the work does, shorter than the issue title. List only open work and work that changed since the last report. Give an issue and its PR as one item. \`metrics\` lists at most ${L.metrics} figures, each \`label\` (${L.label}) and \`value\` (${L.value}, with its unit or trend). The \`label\` says what the figure counts. The \`value\` gives the figure with its target or baseline.`,
        `\`missing\` lists at most ${L.missing} things you could not read. Put in it only a command or read that your answer needed and that was refused, also a refusal by the sandbox of your provider, not only in your text. Never put a write, an edit or a plan file in it. Each item has \`what\` (at most ${L.what} characters), \`reason\` (${L.reason}), \`provider\` (${L.provider}; give ${missingProvider}) and \`source\`: \`sandbox\` for a refusal by the sandbox of your provider, \`broker\` for a denial by an APM permission, \`other\` for any other refusal. Give an empty list when nothing was refused.`,
        `\`changes\` lists at most ${L.changes} lines of ${L.change} characters: what changed since the last report, or empty. Each array can be empty. A limit counts characters. A report over a limit is refused.`,
        `\`details\` is Markdown of 1 to ${L.details} characters, or null. Write it when the question asks for a full list, a change log or a check of an effect. Start it with three short sections in the report language: context, gap and fix. For a check, name each data source or command and its result. Write each line break in it as \\n in the JSON string. Otherwise give null.`,
      ];
    }
    default:
      throw new Error(`the engine has no report envelope for the ${job.role} role`);
  }
}

// The loopback line of an implementer turn: the declared ports (`permissions.loopbackPorts`, minus the reserved ones) and
// the one `curl` form the broker allows for them (rule `loopback-curl`). No usable port: no line.
function loopbackLines(config) {
  const reserved = new Set(reservedLoopbackPorts());
  const ports = [...new Set(config.permissions?.loopbackPorts ?? [])].filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535 && !reserved.has(p));
  if (!ports.length) return [];
  return [`To reach your own server on loopback port${ports.length > 1 ? "s" : ""} ${ports.join(", ")}, put \`-q\` first: \`curl -q -s http://127.0.0.1:${ports[0]}/…\`. A \`curl\` without \`-q\` or \`--disable\` as its first argument is denied.`];
}

// One stable label of the kit that built a prompt: the version, with the commit when the version does not name it.
export function kitStamp({ version, commit } = {}) {
  if (!version) return null;
  return commit && !String(version).includes(commit) ? `${version} (${commit})` : String(version);
}

// A session that kept its conversation across a kit update still holds the old skill text: say so, and say what to do.
export function kitVersionLines(change) {
  if (!change?.from || !change?.to) return [];
  return ["", `The kit version changed from ${change.from} to ${change.to} since your last turn. Read the apm-work-issue skill again before any work: its text, and the files it names, may have changed.`];
}

// A Codex session runs in a sandbox that stops Chrome. The plan's browser command must then run outside it.
function browserEscalationLines(provider, browser) {
  if (!browser || providerFor(parseTarget(provider ?? "").provider)?.capabilities?.browser !== "escalate") return [];
  return ["", "This plan runs a browser. When Chrome stops in the sandbox (for example `browserType.launch: Target page, context or browser has been closed`, or `SIGABRT`), run the same browser command of the plan again outside the sandbox: request `sandbox_permissions: \"require_escalated\"` and give a short reason. Do not report `failed` for that sandbox error."];
}

// The skill line of an implementer turn: which configured, installed skill to load for which kind of change, before the
// first edit. hints: { design, docs, docPaths } from skillHints (null or empty: no line). A turn that has no skill to name gets none.
function skillLines(hints, wanted) {
  if (!hints || !wanted) return [];
  const docPaths = Array.isArray(hints.docPaths) ? hints.docPaths : DEFAULT_DOC_PATHS;
  const docs = docPaths.length ? Object.entries(hints.docs ?? {}) : [];
  if (!hints.design && !docs.length) return [];
  const docScope = docPaths.join(", ");
  const parts = [
    ...(hints.design ? [`for design work, the \`${hints.design}\` skill`] : []),
    ...docs.map(([language, name]) => `for a repository document (${docScope}) in ${language}, the \`${name}\` skill`),
  ];
  return ["", `Load each skill by name. Load before the first edit: ${parts.join("; ")}. A change with no repository document and no design work needs no skill. Name the skill you used for each kind of work, or the reason there was none, in your handover.`];
}

// The engine's facts for the verifier's process checks: the handover range the latest self-review must cover and the
// reviewers planned for the PR against those that returned.
function verifyFacts(v, config = {}) {
  if (!v) return [];
  const lines = ["", "Engine facts for the process checks:"];
  const { current, previous } = v.range ?? {};
  if (config.selfReview?.enabled === true) {
    lines.push(`- Check the ${selfReviewSkill(config)} verdict and skill trace.`);
    lines.push(current
      ? `- Handover head ${current}; ${previous ? `the latest self-review covers ${previous}..${current}` : "this is the first handover, so the self-review covers the whole change"}.`
      : "- No handover head is recorded; take the range from the PR body's latest self-review entry and check it starts at the previous handover.");
  } else {
    lines.push("- Self-review is disabled (`selfReview.enabled: false`); do not require a Self-review entry or a self-review skill trace.");
  }
  const r = v.reviews;
  if (!r) lines.push("- The engine has no reviewer record for this PR. Read the plan comment for the planned reviewers.");
  else if (!r.planned) lines.push("- The plan asks for no independent reviewer.");
  else lines.push(`- Reviewers: ${r.returned}/${r.planned} returned${r.skipped ? `, ${r.skipped} skipped by a maintainer approval` : ""}${r.missing ? `, ${r.missing} never reported` : ""}; they reviewed ${r.head}. Every finding they posted must be fixed by a commit or rejected with factual evidence.`);
  const s = v.skills;
  if (s?.unavailable) lines.push("- Skill check unavailable; run `apm-flow skills check <pr>`.");
  else if (s) {
    const list = (items) => (items.length ? items.map((x) => `\`${x}\``).join(", ") : "none");
    lines.push(`- Skills: required ${list(s.required)}; loaded ${list(s.loaded)}; missing ${list(s.missing)}. A missing skill is a blocking issue naming it, unless the handover says it could not load for the run's provider.`);
    for (const [name, why] of Object.entries(s.reasons ?? {})) lines.push(`  - \`${name}\`: ${why}`);
  }
  const ds = v.decisions ?? [];
  if (ds.length) {
    lines.push("- Answered maintainer decisions on this PR or its issue (the engine relayed each answer as an `<!-- apm:decision -->` comment):");
    for (const d of ds) lines.push(`  - ${d.id} by ${d.by}${d.pr ? ` on PR #${d.pr}` : ""}${d.head ? ` on head ${shortSha(d.head)}` : ""} (the ${d.role} asked: ${d.question}): ${d.option}${d.note ? `; note: ${d.note}` : ""}`);
    lines.push("  These are maintainer input: quote them and check the PR respects them. Do not report `needs-user` for a question that one of them covers while the facts it answered are unchanged. Cite the decision instead. A decision answers the head it names. It is no waiver for a blocking issue on another head.");
  }
  lines.push(...sameAsLines(v.asks));
  return lines;
}

// The answered `ask` decisions of this PR or issue that a configured maintainer answered (no agent): what the verifier
// counts as maintainer input. Only a worker's question counts: an engine card (verifier-loop, stage-accept, handback,
// merge) answers a state of one head, not a question to the verifier. A decision on another PR of the same issue does
// not count; one with no PR counts when it is on the job's issue. The question is not cut: its last words can tell two
// questions apart.
const WORKER_ROLES = ["verifier", "implementer", "planner"];
export function maintainerDecisions(all, job, maintainers) {
  const flat = (s) => String(s).replace(/\s+/g, " ");
  return all
    .filter((d) => d.kind === "ask" && (d.status === "answered" || d.status === "applied") && d.answer && !d.answer.fromAgent
      && isMaintainer(d.answer.by, maintainers) && WORKER_ROLES.includes(d.context?.role)
      && (d.ref?.pr ? d.ref.pr === job.pr : Boolean(job.issue) && d.ref?.issue === job.issue))
    .map((d) => ({
      id: d.id, by: d.answer.by, pr: d.ref?.pr ?? null, head: d.context?.head ?? null, role: d.context.role,
      option: `${d.answer.option} "${d.options.find((o) => o.id === d.answer.option)?.label ?? d.answer.option}"`,
      note: d.answer.note ? flat(d.answer.note) : null,
      question: flat(d.question),
    }));
}

// The open ask cards of an implementer or a verifier on the job's PR or issue: what a worker may name in `sameAs`. A planner's
// card, an engine card (merge, stage, verifier-loop, handback, grant) and a card of another PR or issue are left out.
export function openWorkerAsks(all, job) {
  const flat = (s) => String(s).replace(/\s+/g, " ");
  return all
    .filter((d) => d.kind === "ask" && d.status === "open" && SAME_AS_ROLES.includes(d.context?.role) && !d.context?.stage && !d.context?.grant
      && ((job.pr && d.ref?.pr === job.pr) || (job.issue && d.ref?.issue === job.issue)))
    .map((d) => ({ id: d.id, role: d.context.role, head: d.context.head ?? null, question: flat(d.question) }));
}

// The brief lines for those cards (none when there are none).
export function sameAsLines(asks) {
  if (!asks?.length) return [];
  return [
    "Open maintainer questions on this PR or issue:",
    ...asks.map((a) => `- ${a.id} (the ${a.role} asked${a.head ? ` on head ${shortSha(a.head)}` : ""}): ${a.question}`),
    "If you must report `needs-user` with the same question as one of them, set `sameAs` to its id (for example \"d-12\"). The engine then opens no second card, and one answer settles both. For a different question, leave `sameAs` out.",
  ];
}

// The report contract: the schema in the prompt for every provider, the run id and the
// outbox. The engine reads the last apm-report block of the final message, then the outbox file, and re-asks when
// neither holds a valid report (the re-ask carries the schema again).
// A continued turn in a live session APM created (`job.continued`) got the schema in the session's first prompt, so one
// pointer line replaces the schema; the envelope line (run id, statuses) and the outbox rule stay.
export function reportContract(job, run, stablePrefix = false) {
  if (job.role === "follow-up") {
    return [
      "## Your answer",
      "",
      "Nothing you write goes to GitHub: the engine reads your answer and stores it. Use repository-relative paths; put no token or private machine detail in it.",
      `Your final message ends with exactly one \`\`\`${FOLLOW_UP_FENCE} fenced JSON block, nothing after it. Set "run": "${run}"; v is 4; status is one of ${FOLLOW_UP_STATUSES.join(", ")}; give every field of the schema: summary, needsYou, items, metrics, missing, changes, action (null when there is no new problem) and details (null when the question needs no long answer). Obey each length and count limit.`,
      ...(job.continued ? [] : ["The block follows this JSON Schema:", "", "```json", JSON.stringify(FOLLOW_UP_SCHEMA), "```"]),
    ].join("\n");
  }
  if (!ROUTES[job.role]) throw new Error(`the engine has no report envelope for the ${job.role} role`);
  const intro = [
    "## Your report",
    "",
    "Do not post your report on GitHub and do not set verdict labels: the engine collects your report and publishes it with the bot identity.",
    "Use repository-relative paths for files; never put a local home path, a token or a private machine detail in your report. The privacy guard refuses such text and the engine sends it back to you.",
  ];
  const envelope = [
    `Your final message ends with exactly one \`\`\`apm-report fenced JSON block, nothing after it (\`<kit>/workflow/spec/report.md\`; \`<kit>\` is the package root of the installed kit; \`apm-flow version --root\` prints it). Set "run": "${run}", "role": "${job.role}", "issue": ${job.issue ?? "null"}, "pr": ${job.pr ?? "null"}; status is one of ${Object.keys(ROUTES[job.role]).join(", ")}. Text above the block is the details for the GitHub trail.`,
    ...(job.role === "implementer" ? ["When this turn lists reviewer finding IDs (`<run>:f<n>`) or verifier Blocking item IDs (`<run>:b<n>`), an `awaiting-approval` or `design-review` report answers every listed ID in `findingResults` [{ id, status, reason }]: `fixed`, or `rejected` with a non-empty reason. An ID with no answer stays open."] : []),
    ...(OPTION_ROLES.includes(job.role) ? ["For a maintainer decision, end with a needs-user report containing the question and any options. Do not also open a native question widget. The engine delivers the answer in a later turn."] : []),
  ];
  // The pointer must resolve in every repository APM manages: the kit's spec files are not in its worktree, the CLI is.
  const schema = job.continued
    ? [`The block follows the JSON Schema of this session's first APM prompt. \`apm-flow report template --role ${job.role} --status <status>\` prints a valid starter block.`, ""]
    : ["The block follows this JSON Schema:", "", "```json", JSON.stringify(reportSchema()), "```", ""];
  const outbox = [
    job.role === "verifier"
      ? "Return the complete report (details above the block, then the block) directly in your final message. Do not write any report file."
      : `If the details are too long for a message, or you have artifacts (screenshots, logs), write the whole report (details, then the block) to \`${outboxRel(run)}\` in your worktree and put the artifacts next to it. Do not commit that folder.`,
  ];
  return (stablePrefix ? [...intro, ...schema, ...envelope, ...outbox] : [...intro, ...envelope, ...schema, ...outbox]).join("\n");
}

// The role's envelope as Paseo's outputSchema. Codex is the only provider that enforces one (the backend
// drops it for the others). Its strict mode needs every property required and no conditional keywords, so this is the
// role's envelope flattened: one role, its statuses, run fixed.
export function codexOutputSchema(job, run) {
  // Strict mode: every property required, no conditional keywords, run fixed. A follow-up's `action` and `details` are nullable already.
  if (job.role === "follow-up") {
    const { $schema, title, ...schema } = FOLLOW_UP_SCHEMA;
    return { ...schema, properties: { ...schema.properties, v: { type: "integer", enum: [4] }, run: { type: "string", enum: [run] } } };
  }
  const routes = ROUTES[job.role];
  const nullable = (type) => ({ type: [type, "null"] });
  const subscribe = { type: ["object", "null"], additionalProperties: false, required: ["signal", "target"], properties: { signal: { type: "string", enum: SIGNALS }, target: nullable("integer") } };
  // A planner's or implementer's option may name one command the resumed run may repeat (report.mjs, validAllows).
  const allows = ALLOWS_ROLES.includes(job.role) ? { type: ["object", "null"], additionalProperties: false, required: ["pattern", "run"], properties: { pattern: { type: "string" }, run: { type: "string", enum: [ALLOWS_RUN] } } } : null;
  const properties = {
    v: { type: "integer", enum: [1] },
    role: { type: "string", enum: [job.role] },
    issue: nullable("integer"),
    pr: nullable("integer"),
    status: { type: "string", enum: Object.keys(routes) },
    next: { type: "string", enum: [...new Set(Object.values(routes).map((r) => r.next))] },
    needs: nullable("string"),
    summary: { type: "string" },
    run: job.role === "implementer" ? { type: "string" } : { type: "string", enum: [run] },
    ...(["verifier", "implementer", "reviewer"].includes(job.role) ? { head: nullable("string") } : {}),
    ...(OPTION_ROLES.includes(job.role) ? {
      options: { type: ["array", "null"], items: { type: "object", additionalProperties: false, required: ["id", "label", "does", "pros", "cons", "subscribe", ...(allows ? ["allows"] : [])], properties: {
        id: { type: "string", enum: OPTION_IDS }, label: { type: "string" }, does: { type: "string" },
        pros: { type: ["array", "null"], items: { type: "string" } }, cons: { type: ["array", "null"], items: { type: "string" } }, subscribe,
        ...(allows ? { allows } : {}),
      } } },
      recommend: { type: ["string", "null"], enum: [...OPTION_IDS, null] },
      recommendWhy: nullable("string"),
    } : {}),
    ...(job.role === "implementer" ? { findingResults: { type: ["array", "null"], items: { type: "object", additionalProperties: false, required: ["id", "status", "reason"], properties: { id: { type: "string" }, status: { type: "string", enum: FINDING_RESULT_STATUSES }, reason: nullable("string") } } } } : {}),
    ...(SAME_AS_ROLES.includes(job.role) ? { sameAs: nullable("string") } : {}),
    ...(SUBSCRIBE_ROLES.includes(job.role) ? { subscribe } : {}),
    ...(job.role === "reviewer" ? {
      focus: nullable("string"),
      findings: { type: ["array", "null"], items: { type: "object", additionalProperties: false, required: ["file", "line", "scenario", "suggestion"], properties: { file: { type: "string" }, line: nullable("integer"), scenario: { type: "string" }, suggestion: { type: "string" } } } },
    } : {}),
  };
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

// The prompt for an admitted job's run.
export function rolePrompt(job, run, config) {
  const provider = parseTarget(job.provider ?? "").provider;
  const identity = config?.agentPrefix && provider
    ? [`Your provider attribution prefix for this session is \`[${provider}]\` (use it wherever a skill writes \`[<agent>]\`).`]
    : [];
  const commands = "Run every git, gh and apm-flow command as its own shell call, never chained with &&, ; or |.";
  const language = languageRule(config);
  const timeZone = timeZoneRule(config);
  // The repository guidance goes after the rules above and before the report contract. A reused session's turn carries
  // only the delta (job.guidanceDelta); no guidance adds no line and no separator.
  const guide = job.guidanceDelta ?? guidanceLines(config);
  const guidance = guide.length ? [...guide, ""] : [];
  if (job.role === "implementer" && job.stablePromptPrefix) {
    return [commands, "", language, timeZone, "", ...guidance, reportContract(job, run, true), "", ...identity, ...task(job, config)].join("\n");
  }
  return [...task(job, config), ...identity, "", commands, "", language, timeZone, "", ...guidance, reportContract(job, run)].join("\n");
}

// Hashes of the implementer prompt without task content: rolePrompt run on a fixed placeholder job, so an issue, title,
// event or path never reaches them. `template` follows the run's arms (preflight, layout); `layout` has the preflight off,
// so it moves only when the layout or the report contract changes.
const PLACEHOLDER = { role: "implementer", issue: 1, phase: "implement", provider: "claude" };
export function promptHashes(config, { handoverPreflight = false, stablePromptPrefix = false } = {}) {
  const hash = (preflight) => hashText(rolePrompt({ ...PLACEHOLDER, handoverPreflight: preflight, stablePromptPrefix }, "run", config));
  return { template: hash(handoverPreflight), layout: hash(false) };
}

// The launcher the engine host plugs into the engine: { backend, build(job, decision, run) }. deps: branchExists
// (default: git in config.root), snapshot() (default: the engine's cached snapshot, for the title).
export function createLauncher(config, dir, { state = filesState(dir), backend = "paseo", branchExists = gitBranchExists(config.root), findWorktree = (issue) => findIssueWorktree(defaultGit, config.root, config.branchPrefix, issue), readLeftovers = (folder) => worktreeLeftovers(defaultGit, folder), snapshot = () => readSnapshot(dir), checkout = ensureCheckout, changedFiles = gitChangedFiles, runsOf = (issue) => listRuns(state).filter((r) => r.role === "implementer" && r.ref?.issue === issue), kitVersion = kitStamp({ version: VERSION, commit: COMMIT }) } = {}) {
  // The kit version the session's last prompt came from, read in order: the binding (set when a turn reached the session),
  // the previous run of the session, its first run (bindings and runs of older engines have no record: no line).
  const kitChange = (binding, run, current, st) => {
    const stamped = (id) => {
      try {
        return id ? kitStamp(readRun(st, id)?.experimentVersion) : null;
      } catch {
        return null;
      }
    };
    const from = binding?.agent?.kitVersion ?? stamped(run?.session?.previousRun) ?? stamped(run?.session?.originRun);
    return from && current && from !== current ? { from, to: current } : null;
  };
  // The skill check for the verifier's prompt: the PR's changed files (base...head, read in the detached checkout), the
  // issue's labels and its implementer runs. A read error never stops the verifier: it gives { unavailable: true }.
  const verifierSkills = (job, cwd, snap, labels, head) => {
    try {
      const files = changedFiles(cwd, `origin/${branchOrGuess(snap?.defaultBranch || originHead(config.root), "verifier skill check")}`, head ?? "HEAD");
      const runs = job.issue ? runsOf(job.issue) : [];
      const { required, loaded, missing, reasons } = skillsOf({ config, files, labels, runs });
      return { required, loaded, missing, reasons };
    } catch {
      return { unavailable: true };
    }
  };
  // A read error never stops the verifier: it gets no decisions.
  const verifierDecisions = (job) => {
    try {
      return maintainerDecisions(allDecisions(state), job, config.maintainers ?? []);
    } catch {
      return [];
    }
  };
  const workerAsks = (job) => {
    try {
      return openWorkerAsks(allDecisions(state), job);
    } catch {
      return [];
    }
  };
  return {
    backend,
    build(job, decision, run) {
      const snap = snapshot();
      const item = (job.pr && snap?.prs?.find((p) => p.number === job.pr)) || (job.issue && snap?.issues?.find((i) => i.number === job.issue)) || null;
      const provider = parseTarget(decision?.provider ?? job.provider ?? "").provider || null;
      const expectedHead = job.role === "reviewer" ? job.review?.head ?? item?.headRefOid ?? null : run?.targetHead ?? item?.headRefOid ?? null;
      let cwd = config.root;
      if (job.role !== "implementer") {
        // Prepare the detached checkout before building the prompt so a failed checkout never builds or starts a run.
        const defaultBranch = branchOrGuess(snap?.defaultBranch || originHead(config.root), "launcher checkout");
        cwd = checkout(config.root, dir, run.run, job.pr ? { pr: job.pr, head: expectedHead, base: defaultBranch } : { branch: defaultBranch });
      }
      // The implementer's worktree: the one stored on the create intent when this is a retried create (the same source as
      // the first attempt, whatever git lists now), else the lookup. The turn may go to a live session instead of a new
      // agent, so nothing is read from the folder here (`reuse` does, when an agent is created).
      let wt = null;
      if (job.role === "implementer") {
        const stored = run?.startIntent?.worktree;
        wt = stored ? { key: stored.key, spec: stored.spec } : worktreeFor(job, config, { branchExists, findWorktree });
      }
      const issueLabels = labelNames((job.issue && snap?.issues?.find((i) => i.number === job.issue)) || item);
      const verify = job.role === "verifier" && job.pr ? { head: expectedHead, range: handoverRange(readBinding(state, job.issue)), reviews: reviewSummary(readReview(state, job.pr)), skills: verifierSkills(job, cwd, snap, issueLabels, expectedHead), decisions: verifierDecisions(job), asks: workerAsks(job) } : null;
      const isImplementer = job.role === "implementer";
      const issueItem = (job.issue && snap?.issues?.find((i) => i.number === job.issue)) || null;
      const binding = isImplementer && job.issue ? readBinding(state, job.issue) : null;
      // The plan needs a browser: the job, the admission decision, the binding or the issue's newest plan says so.
      const browser = isImplementer && (job.browser === true || decision?.browser === true || binding?.browser === true || issueNeedsBrowser(issueItem, config) === true);
      // The design skill goes to a Design issue and to a plan that runs a browser or touches UI paths.
      const isDesign = issueLabels.includes("Design") || (isImplementer && (browser || issueTouchesUi(issueItem, config) === true));
      const hints = isImplementer && provider ? skillHints({ config, provider, design: isDesign }) : null;
      // A reused session got the kit's text when it started; say when the kit changed since its last prompt.
      const kitVersionChange = isImplementer && (job.continued || run?.session) ? kitChange(binding, run, kitVersion, state) : null;
      // The same rule for the repository guidance: a reused session gets it again only after it changed or was removed.
      const guidanceDelta = isImplementer && (job.continued || run?.session) ? guidanceDeltaLines(binding?.agent?.guidance, config) : null;
      const preflightOn = config.handoverPreflight === true;
      const followUpRecord = job.role === "follow-up" ? getFollowUp(state, job.followUp) : null;
      const common = {
        prompt: rolePrompt({
          ...job, ...(provider ? { provider } : {}), ...(followUpRecord ? { followUpRecord } : {}), phase: decision.job?.phase ?? job.phase, ...(verify ? { verify } : {}), ...(job.role === "implementer" ? { openAsks: workerAsks(job) } : {}), ...(hints ? { skillHints: { ...hints, isDesign } } : {}), ...(browser ? { browser: true } : {}), ...(kitVersionChange ? { kitVersionChange } : {}), ...(guidanceDelta ? { guidanceDelta } : {}), ...(wt?.spec?.mode === "existing" ? { heldBranch: wt.spec.branch } : {}),
          handoverPreflight: preflightOn,
          ...(isImplementer ? { handoverRules: rulesIncluded(config, run.repo ?? snap?.repo, job.issue) } : {}),
        }, run.run, config),
        // The agent's name carries the issue's title whenever the run has an issue (the PR's title only for a PR without one).
        title: (job.issue && snap?.issues?.find((i) => i.number === job.issue)?.title) || item?.title || "",
        workspaceTitle: workspaceTitle({ role: job.role, review: job.review, ref: { issue: job.issue, pr: job.pr } }, item?.title ?? ""),
        outputSchema: codexOutputSchema(job, run.run),
      };
      // Only the implementer uses the issue worktree. The other roles read in their own detached checkout, at the head
      // they are about to judge (the reviewer's slot head, else the PR's current head) or the default branch.
      if (job.role !== "implementer") {
        return { ...common, cwd, worktree: null, worktreeKey: null, project: agentProject(dir, snap?.repo ?? run.repo) };
      }
      // The implementer's worktree workspace joins the repository's agents project too, like every other role's.
      common.experimentVersion = experimentVersion({ commit: COMMIT, version: VERSION, skillPreflight: config.skillPreflight === true, selfReview: config.selfReview?.enabled === true, skill: selfReviewSkill(config), ...promptHashes(config, { handoverPreflight: preflightOn }), ...(config.handoverRulesExperiment === true ? { rules: hashText(handoverRules()) } : {}) });
      return { ...common, kitVersion, guidanceHash: guidanceHash(config), cwd: config.root, worktree: wt.spec, worktreeKey: wt.key, project: agentProject(dir, snap?.repo ?? run.repo), ...(wt.blocked ? { blocked: wt.blocked } : {}) };
    },
    // A new agent is about to start in `built`'s existing worktree: reads what the folder holds (or takes `stored`, the
    // read of an earlier attempt, which the first attempt's own writes would change) and tells the session. Returns
    // `built` with `reused` and the text added to its prompt; any other worktree is returned as it is.
    reuse(built, job, run, stored = null) {
      if (built.worktree?.mode !== "existing") return built;
      const reused = stored ?? { path: built.worktree.path, branch: built.worktree.branch, ...readLeftovers(built.worktree.path) };
      return { ...built, reused, prompt: [built.prompt, "", ...reuseText(reused, { canonical: branchFor(config.branchPrefix, job.issue), run: run.run })].join("\n") };
    },
  };
}
