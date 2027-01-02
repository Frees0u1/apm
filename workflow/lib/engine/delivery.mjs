// Result delivery (spec: workflow/spec/engine.md "Delivery"). The engine collects a
// run's report itself; the worker only has to produce it. Two sources, in order:
//   1. the last assistant message: the last ```apm-report block in it;
//   2. the outbox file <worktree>/.apm/outbox/<run>/report.md (git-ignored, inside every sandbox), for a report too long
//      for a message or with artifacts next to it.
// When neither holds a valid report of the run, the agent is re-asked (backend.send) at most `reasks` times (default 2);
// after that the run is `no_report`, with the sources checked. The publisher (publisher.mjs) puts the report on GitHub.
//
// Also here, the verifier rules: a verifier-specific timeout (config verifier.timeoutMinutes, default 20), the CI gate
// (a verifier starts on a head whose checks are green and whose implementer is not mid-turn; a red head stops a live
// one), and "every PendingReview PR has a verdict for its head or a live verifier run; otherwise the engine queues one"
// (subject to admit(), like every job).
import { UNKNOWN_MODEL_KEY } from "./stalls.mjs";
import { engineState } from "./state/index.mjs";
import { stateFromAgent } from "./backend.mjs";
import { hasActiveTest } from "../test-slot.mjs";
import { firstLine, shortSha } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { isInside } from "../paths.mjs";
import { retargetReviewer, reviewerHeadOf, reviewGate } from "./reviews.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hasManualLabel, issueFromBranch } from "../protocol.mjs";
import { WORKTREE_SETTINGS } from "../providers/index.mjs";
import { extractReport, FENCE, reportSchema, reportText } from "../report.mjs";
import { commentBody } from "./comment-body.mjs";
import { assertPublicText } from "../../../server/github-privacy.mjs";
import { blockingItems } from "../corrections.mjs";
import { extractPlan, PLAN_FENCE, planOptions } from "../plan.mjs";
import { verdictInfoFor, COMPLETED } from "../verdict.mjs";
import { askOpenOf, askSettledOf } from "./decisions.mjs";
import { assistantQuotaRejection, clearQuotaRejection, deliverMessage, messageId, quotaRejection, strictQuotaRejection, suspendRun } from "./recovery.mjs";
import { readBinding } from "./implementers.mjs";
import { ACTIVE_STATES, hasHandle, OPEN_STATES, readRun, transition, updateRun } from "./runs.mjs";
import { ciState } from "./snapshot.mjs";
import { subscriptionOf } from "./subscription.mjs";
import { closesOpenIssue, openPrForIssue, prLink } from "./link.mjs";
import { mergedChecker, readMerges, syncOf, WAIVED_VERDICT } from "./merge.mjs";
import { latestApproval } from "./merge-queue.mjs";
import { runtimeGates } from "./admit.mjs";
import { clearStall, readStalls, recordStall } from "./stalls.mjs";
import { FOLLOW_UP_FENCE, followUpReportIn, unknownReport } from "./follow-ups.mjs";

import { withEvidence } from "./evidence.mjs";
import { cancelByEngine, stopAgent, stopForCancel } from "./stop.mjs";
import { skillDirs } from "../skill-check.mjs";

export const OUTBOX = path.join(".apm", "outbox");
export const outboxDir = (cwd, run) => path.join(cwd, OUTBOX, run);
export const outboxReport = (cwd, run) => path.join(outboxDir(cwd, run), "report.md");
// The worktree-relative path the prompt names (always with forward slashes).
export const outboxRel = (run) => `.apm/outbox/${run}/report.md`;
// A report file larger than this is not read (a GitHub comment holds 65,536 characters; the publisher trims to fit).
export const OUTBOX_MAX_BYTES = 1 << 20;
export const DEFAULT_VERIFIER_TIMEOUT_MINUTES = 20;

// The message that re-asks an agent for its report (the same loop the Paseo CLI uses).
// A planner's `planned` report whose plan is missing or invalid is asked again with the plan's problems: its whole
// report (the plan, then the block) is what has to come back.
// A report block that was there but rejected (a summary too long, a missing field) is named, so the agent fixes it
// instead of sending the same block again. The missing or rejected block's re-ask carries the full JSON Schema: a
// continued turn's instructions only point to it (launcher.mjs reportContract).
const schemaText = () => `\n\nThe block follows this JSON Schema:\n\n\`\`\`json\n${JSON.stringify(reportSchema())}\n\`\`\``;
const followUpReask = (run, rejected) =>
  `Your run ended without a valid answer${rejected ? ` (yours was rejected: ${rejected})` : ""}. Respond again with only your final answer: one \`\`\`${FOLLOW_UP_FENCE} fenced JSON block as your instructions describe, with "run": "${run}", nothing else. Do not write any file and do not post anything to GitHub.`;
export const reask = (run, planProblem = null, rejected = null, role = null) =>
  role === "follow-up" ? followUpReask(run, rejected) : reportReask(run, planProblem, rejected, role);
const reportReask = (run, planProblem, rejected, role) => {
  if (planProblem) return `Your plan was not accepted: ${planProblem}. Respond again with your whole report: the plan with its corrected \`\`\`${PLAN_FENCE} block, then the \`\`\`${FENCE} block, nothing after it. If it is too long for a message, write it to ${outboxRel(run)} in your worktree and still end with the block.`;
  const lead = `Your run ended without a valid apm-report block${rejected ? ` (yours was rejected: ${rejected})` : ""}.`;
  // A planner's report is the plan, then the block: only the whole report answers the re-ask.
  if (role === "planner") return `${lead} A planner's report is the plan, then the block. Respond again with your whole report: the plan (goal, scope, non-goals, files and interfaces, risks, acceptance criteria) closed by one \`\`\`${PLAN_FENCE} block, then one \`\`\`${FENCE} fenced JSON block, nothing after it. If it is too long for a message, or your final message can only be the bare JSON report, write the whole report to ${outboxRel(run)} in your worktree and still end with the block.${schemaText()}`;
  if (role === "verifier") return `${lead} Respond again with only your final report directly in your message: one \`\`\`${FENCE} fenced JSON block as the report contract in your instructions describes, nothing else. Do not write any report file.${schemaText()}`;
  return `${lead} Respond again with only your final report: one \`\`\`${FENCE} fenced JSON block as the report contract in your instructions describes, nothing else. If the details are too long for a message, write the whole report to ${outboxRel(run)} in your worktree and still end with the block.${schemaText()}`;
};

// An implementer's `design-review` report on a PR that is no longer a draft: the design is accepted already, so the
// handover is refused and asked again (null when it stands). Any gh failure lets the report stand.
// The PR of a handover: the run's, the report's, else the issue's open PR (the one the publisher would post on).
// Null when there is none, or when gh cannot answer synchronously.
function handoverPrOf(engine, r, report) {
  const named = r.ref?.pr ?? report.pr ?? null;
  if (named) return named;
  const list = typeof engine.gh.openPrs === "function" ? engine.gh.openPrs() : engine.gh.json("pr", "list", "--state", "open", "--limit", "200", "--json", "number,headRefName,isCrossRepository,isDraft,closingIssuesReferences");
  if (list && typeof list.then === "function") {
    list.catch((e) => ignore("async gh not supported synchronously", e));
    return null;
  }
  return openPrForIssue(list || [], r.ref?.issue ?? report.issue, engine.config)?.number ?? null;
}

export function designHandoverRefusal(engine, r, report) {
  if (r.role !== "implementer" || report?.status !== "design-review") return null;
  if (!engine.gh) return null;
  try {
    const pr = handoverPrOf(engine, r, report);
    if (!pr) return null;
    const view = engine.gh.json("pr", "view", String(pr), "--json", "isDraft");
    if (view && typeof view.then === "function") {
      view.catch((e) => ignore("async gh.json not supported synchronously", e));
      return null;
    }
    return view && view.isDraft === false ? `PR #${pr} is Ready for review, so its design is accepted` : null;
  } catch (e) {
    ignore("the live draft state is best effort", e);
    return null;
  }
}

export const designHandoverReask = (run, refusal) =>
  `Your report was not published: ${refusal}. A design-review handover is only for a draft PR. The maintainer accepted the design, so implement the planned change on this PR first, run the checks and push. Then hand back \`awaiting-approval\`. If no code is left to write, hand back \`awaiting-approval\` at once. Use \`needs-user\` if you need a decision. Respond again with your final report: the details, then one \`\`\`${FENCE} fenced JSON block with the same "run": "${run}", nothing after it. Do not post anything to GitHub yourself.`;

// The message that bounces a privacy-refused report back to the same agent session (publisher.mjs). The refusal
// names only a category, never the rejected value, so the message passes only that first line on. The agent must
// resubmit only its report — no new review, no new work — with the private data removed: repository-relative
// file references instead of local paths, and no tokens or private machine details.
export const sanitizeReask = (run, refusal) =>
  `Your report was not published: ${refusal} Remove the private information and respond again with only your final report: the same details with the private data removed (use repository-relative file references, no local home paths, tokens or private machine details), then one \`\`\`${FENCE} fenced JSON block with the same "run": "${run}" and the same role, status and fields as before, nothing after it. Do not redo the work and do not post anything to GitHub yourself.`;

// Whether a report found for a run belongs to it: its role, and its run id, issue and PR where the report names them.
export function reportMatches(report, r) {
  if (!report || report.role !== r.role) return false;
  if ((r.session || report.run) && report.run !== r.run) return false;
  if (report.issue && r.ref?.issue && Number(report.issue) !== Number(r.ref.issue)) return false;
  if (report.pr && r.ref?.pr && Number(report.pr) !== Number(r.ref.pr)) return false;
  return true;
}

// The report of run `r` in `text`: { report, text, why, plan }. `report` is null when the text holds none that is valid
// and belongs to the run; `why` then says what is wrong. A planner's `planned` report counts only with a valid plan
// block above it (plan.mjs, checked against config); `plan` then names the plan's problems.
export function reportIn(text, r, config = null) {
  if (r.role === "follow-up") return followUpReportIn(text, r);
  if (text == null) return { report: null, text: null, why: "nothing to read" };
  const { report, errors } = extractReport(text, { lenient: true });
  if (reportMatches(report, r) && r.role === "planner" && report.status === "planned") {
    const p = extractPlan(reportText(text), planOptions(config, { issueType: r.issueType }));
    if (!p.plan) return { report: null, text: null, why: `plan: ${p.errors.join("; ")}`, plan: p.errors.join("; ") };
  }
  if (reportMatches(report, r)) return { report, text: reportText(text), why: null };
  const why = report && report.role !== r.role ? `report role ${report.role} is not ${r.role}` : report ? `the report names another run (${report.run ?? `#${report.issue ?? report.pr}`})` : errors.join("; ");
  return { report: null, text: null, why };
}

// Reads the outbox report of run `r`: { path, text } (text null when there is no readable file), or null when the run
// has no known worktree. Only a regular file inside the worktree is read: a symlink (or a folder linked out of the
// worktree) could make the engine publish a file the worker should not reach.
export function readOutbox(r) {
  if (!r.cwd) return null;
  const file = outboxReport(r.cwd, r.run);
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile()) return { path: file, text: null, why: st.isSymbolicLink() ? "a symlink, not a file" : "not a file" };
    const root = fs.realpathSync(r.cwd);
    if (!isInside(fs.realpathSync(file), root, { strict: true })) return { path: file, text: null, why: "outside the worktree" };
    if (st.size > OUTBOX_MAX_BYTES) return { path: file, text: null, why: `larger than ${OUTBOX_MAX_BYTES} bytes` };
    return { path: file, text: fs.readFileSync(file, "utf8") };
  } catch (e) {
    return { path: file, text: null, why: e.code === "ENOENT" ? "no file" : e.message };
  }
}

// Removes run `r`'s outbox folder (after its agent is archived: nobody needs its files any more). Never throws.
export function removeOutbox(r) {
  if (!r?.cwd || !r.run) return;
  try {
    fs.rmSync(outboxDir(r.cwd, r.run), { recursive: true, force: true });
  } catch (e) {
    ignore("an outbox that cannot be removed only stays on disk", e);
  }
}

// Also creates the run's scratch directory `<cwd>/.apm/tmp/`: screenshots, a PR body and other temporary files go there
// (inside the worktree, so no permission is asked, and out of `git status`).
// Keeps the outbox out of commits in a worktree whose repository predates `/.apm/` in .gitignore: adds `/.apm/` to the
// repository's info/exclude (shared by its worktrees). Returns whether it changed the file; never throws.
export function excludeOutbox(cwd) {
  if (!cwd) return false;
  try {
    fs.mkdirSync(path.join(cwd, ".apm", "tmp"), { recursive: true });
    const res = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"], { cwd, encoding: "utf8" });
    const file = res.status === 0 ? res.stdout.trim() : "";
    if (!file) return false;
    const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const have = text.split("\n").map((l) => l.trim());
    // `.apm/` (outbox, scratch) and the compiled provider settings confine.mjs writes into the worktree.
    const missing = [["/.apm/", ["/.apm/", ".apm/", "/.apm", ".apm"]], ...WORKTREE_SETTINGS.map((f) => [`/${f}`, [`/${f}`, f]])]
      .filter(([, names]) => !names.some((n) => have.includes(n))).map(([line]) => line);
    if (!missing.length) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`);
    return true;
  } catch {
    return false;
  }
}

// A turn's identity: its id when the backend has one, else its time.
export const turnKey = (turn) => String(turn.id ?? turn.at ?? "");

// The skills the run loaded since its dispatch, for the run record: { skills, truncated? }, or `null` (unknown) when the
// backend cannot read them or the read failed. Never throws: evidence must not change how a run is collected.
async function readSkills(engine, backend, r) {
  if (typeof backend.skillsLoaded !== "function") return null;
  try {
    const res = await backend.skillsLoaded(r.backend, {
      since: r.delivery?.dispatchedAt ?? r.times?.started ?? null,
      skillsDirs: skillDirs(engine.config, r.provider, r.cwd ?? ""),
      provider: r.provider ?? null,
    });
    if (!res) return null;
    return { skills: res.skills, ...(res.truncated ? { truncated: true } : {}) };
  } catch (e) {
    try {
      engineState(engine).events.append({ kind: "run.skills-unreadable", run: r.run, error: firstLine(e) }, engine.now());
    } catch (noteError) {
      ignore("the note of an unreadable skills record is best effort", noteError);
    }
    return null;
  }
}

// Whether the agent of an ended run works again: an implementer's worktree has a live `apm-flow test`, or the backend
// lists the agent in a running or waiting turn (best effort: an unreadable status means no).
async function agentActive(engine, backend, r) {
  if (r.role === "implementer" && r.cwd && (engine.hasActiveTest ?? hasActiveTest)(r.cwd)) return true;
  try {
    return ["running", "waiting"].includes(stateFromAgent(await backend.status?.(r.backend)));
  } catch (e) {
    ignore("the agent status is best effort: the run counts as idle", e);
    return false;
  }
}

// The stable outcome entries of a run's findings: `<run>:f<n>` per reviewer finding, `<run>:b<n>` per top-level
// Blocking item of a verifier fail (1-based), each open. Other roles and statuses have none (undefined). The entries stay
// top-level on the run record: `run.result` is never changed, so report validation holds.
export function initialFindingOutcomes(run, report, text) {
  let ids = null;
  if (run.role === "reviewer" && report.status === "reviewed") ids = (report.findings || []).map((_, i) => `${run.run}:f${i + 1}`);
  else if (run.role === "verifier" && report.status === "fail") ids = blockingItems(text).map((_, i) => `${run.run}:b${i + 1}`);
  return ids ? ids.map((id) => ({ id, status: "open", reason: null, resolvedByRun: null, resolvedAt: null })) : undefined;
}

// The source run record that a finding ID `<run>:<f|b><n>` names (split at the last `:`, as run IDs can hold one), when the
// implementer run `r` may answer it; else null. The source is a reviewer run for `f`, a verifier run for `b`, holds the ID in
// its `findingOutcomes`, and is on the same PR as `r` (or, when neither run has a PR, on the same issue).
function findingSource(st, r, id) {
  const cut = id.lastIndexOf(":");
  const source = cut > 0 ? readRun(st, id.slice(0, cut)) : null;
  if (!source || source.role !== (id[cut + 1] === "f" ? "reviewer" : "verifier") || !source.findingOutcomes?.some((o) => o.id === id)) return null;
  if (r.ref?.pr || source.ref?.pr) return source.ref?.pr === r.ref?.pr ? source : null;
  return r.ref?.issue && source.ref?.issue === r.ref.issue ? source : null;
}

// Records an implementer's `findingResults` on the source run records. The patch is a function under the source run's
// lock, so a concurrent writer's change to the record is kept. An archived record is updated too. A later answer to the
// same ID replaces the earlier one. An ID that fails a test is skipped; one `finding.results-skipped` event names the
// skipped IDs. Never throws: a failed write also counts as skipped. Returns { recorded, skipped }.
export function recordFindingResults(engine, r, res, now) {
  const recorded = [];
  const skipped = [];
  const list = Array.isArray(res?.findingResults) ? res.findingResults : [];
  const st = engineState(engine);
  for (const x of list) {
    try {
      const id = String(x?.id ?? "");
      const source = findingSource(st, r, id);
      if (!source) {
        skipped.push(id);
        continue;
      }
      const at = new Date(now).toISOString();
      // The record can change between the read above and the lock: the patch then finds no entry and writes nothing.
      let wrote = false;
      updateRun(st, source.run, (cur) => {
        if (!cur.findingOutcomes?.some((o) => o.id === id)) return null;
        wrote = true;
        return { findingOutcomes: cur.findingOutcomes.map((o) => (o.id === id ? { ...o, status: x.status, reason: x.status === "rejected" ? x.reason : null, resolvedByRun: r.run, resolvedAt: at } : o)) };
      }, now);
      (wrote ? recorded : skipped).push(id);
    } catch (e) {
      skipped.push(String(x?.id ?? ""));
      ignore("a finding answer that cannot be recorded only leaves its entry open", e);
    }
  }
  if (skipped.length) st.events.append({ kind: "finding.results-skipped", run: r.run, ids: skipped }, now);
  return { recorded, skipped };
}

// Collect: for each ended run, the last message, then the outbox file; re-ask up to `engine.reasks` (2) times; then
// no_report with the sources checked.
export async function collect(engine, runs) {
  const now = engine.now();
  const out = [];
  // A run on paused work (work.mjs) is left as it is: no re-ask wakes its agent until `work resume`.
  const paused = pausedWork(engine.store);
  for (const r of runs.filter((x) => x.state === "ended" && !paused.some((p) => p.issue === x.ref?.issue || (p.pr && p.pr === x.ref?.pr)))) {
    const backend = engine.backends?.[r.backend?.kind];
    if (!backend) continue;
    const checked = [];
    const why = [];
    const turn = await backend.lastTurn(r.backend);
    // A re-asked run is collected only from a turn newer than the one that failed: a backend may still list the agent
    // idle with that turn on the next tick, which would burn every re-ask at once. Up to the start grace; after it the
    // agent's silence counts as the answer.
    const asked = r.delivery?.askedAt;
    const dispatched = r.delivery?.dispatchedAt;
    const stale = turn && dispatched && (turnKey(turn) === r.delivery?.previousTurn || Date.parse(turn.at) < Date.parse(dispatched));
    if (stale && now - Date.parse(dispatched) < (engine.startGraceMs ?? 120_000)) continue;
    if (asked && (!turn || turnKey(turn) === r.delivery?.failedTurn) && now - Date.parse(asked) < (engine.startGraceMs ?? 120_000)) continue;
    checked.push("last message");
    let found = reportIn(stale ? null : turn?.text ?? null, r, engine.config);
    let source = "last-message";
    let at = turn?.at ?? null;
    // The problem of a block that was there but invalid, for the re-ask (null when there was no block to fix).
    const rejectedWhy = (f) => (f.why && f.why !== "nothing to read" && !f.why.startsWith(`no \`\`\``) ? f.why : null);
    const followUp = r.role === "follow-up";
    let rejected = null;
    if (!found.report) {
      why.push(`last message: ${turn ? found.why : "no last message"}`);
      if (turn) rejected = rejectedWhy(found);
      const box = readOutbox(r);
      checked.push(box ? box.path : "outbox (no worktree recorded for the run)");
      if (box?.text != null) {
        found = reportIn(box.text, r, engine.config);
        source = "outbox";
        at = new Date(now).toISOString();
        if (!found.report) { why.push(`outbox: ${found.why}`); rejected = rejectedWhy(found) ?? rejected; }
      } else if (box) why.push(`outbox: ${box.why}`);
    }
    // Early privacy gate: the same check the publisher runs, applied as soon as a report is collected. A refused
    // report is bounced to the same session below (sanitizeReask) before it can be published or stalled, so the
    // agent fixes its own text in this delivery loop instead of learning of the refusal after the run failed.
    let privacyRefusal = null;
    let designRefusal = null;
    if (found.report) {
      const reportQuota = found.report.status === "failed"
        ? strictQuotaRejection(r.provider, found.report.failure || found.report.summary, at ?? now, now, r.quotaRecoveries)
        : null;
      if (reportQuota) {
        suspendRun(engine, r, reportQuota, turn);
        out.push({ run: r.run, to: "suspended", pool: reportQuota.pool });
        continue;
      }
      try {
        // The exact body the publisher will post (report fields included, local links stripped). A follow-up report
        // never goes to GitHub, so the gate does not apply to it.
        if (!followUp) assertPublicText(commentBody(found.text, { ...found.report, run: r.run }));
      } catch (e) {
        privacyRefusal = firstLine(e);
      }
      // A design-review handover on a PR that is not a draft is never recorded either: it is asked again the same way.
      if (!privacyRefusal) designRefusal = designHandoverRefusal(engine, r, found.report);
      // A privacy-refused report is never recorded as reported: it is re-asked, and past the budget the run is no_report.
      if (!privacyRefusal && !designRefusal) {
        if (r.quotaProbe) clearQuotaRejection(engine.dir, r.quotaProbe, now);
        const findingOutcomes = initialFindingOutcomes(r, found.report, found.text);
        // A verifier pass or fail with report text keeps its Blocking count. Any other report is no sample: the key
        // stays in the patch with no value, so a count from an earlier report of the same run is dropped.
        const blocking = r.role === "verifier" && ["pass", "fail"].includes(found.report.status) && found.text
          ? blockingItems(found.text).length : undefined;
        transition(engineState(engine), r.run, "reported", { blocking, result: found.report, findingOutcomes, quotaProbe: null, skills: await readSkills(engine, backend, r), delivery: { ...(r.delivery || {}), source, path: source === "outbox" ? outboxReport(r.cwd, r.run) : null, at: at ?? new Date(now).toISOString(), text: found.text, checked } }, now);
        out.push({ run: r.run, to: "reported", source });
        continue;
      }
    }
    const quota = quotaRejection(r.provider, r.delivery?.backendFailure, r.delivery?.idleObservedAt, now, r.quotaRecoveries) ??
      quotaRejection(r.provider, r.delivery?.backendError, r.delivery?.idleObservedAt, now, r.quotaRecoveries) ??
      assistantQuotaRejection(r.provider, turn, r, now);
    if (quota) {
      suspendRun(engine, r, quota, turn);
      out.push({ run: r.run, to: "suspended", pool: quota.pool });
      continue;
    }
    if (r.quotaProbe) {
      clearQuotaRejection(engine.dir, r.quotaProbe, now);
      updateRun(engineState(engine), r.run, { quotaProbe: null }, now);
    }
    const errorTime = turn?.errorAt === undefined ? turn?.at : turn.errorAt;
    const currentError = errorTime === null
      ? Boolean(turn.id && !turn.text)
      : Date.parse(errorTime) >= Date.parse(asked ?? dispatched ?? r.times?.started);
    if (r.role === "implementer" && !stale && turn && turnKey(turn) !== r.delivery?.failedTurn &&
        currentError && /^failed to construct executor: unknown model key\b/i.test(turn.error)) {
      const lastError = "The executor could not start because the session model key is unknown.";
      transition(engineState(engine), r.run, "no_report", {
        blocking: undefined, note: lastError, skills: await readSkills(engine, backend, r),
        delivery: { ...r.delivery, checked, lastError, stallCause: UNKNOWN_MODEL_KEY },
      }, now);
      out.push({ run: r.run, to: "no_report", checked });
      continue;
    }
    const grace = engine.reportGraceMs ?? (backend.kind === "paseo" ? 30_000 : 0);
    const idleSince = r.delivery?.idleObservedAt ?? r.times?.ended;
    if (grace > 0 && idleSince && now - Date.parse(idleSince) < grace) continue;
    // No re-ask while the agent works: its own `apm-flow test` still runs, or a turn of its own started after the run ended
    // (the wake-up of a background task). The run goes back to `running` with no ask counted.
    if (await agentActive(engine, backend, r)) {
      transition(engineState(engine), r.run, "running", { delivery: { ...(r.delivery || {}), idleObservedAt: null } }, now);
      out.push({ run: r.run, to: "running", resumed: true });
      continue;
    }
    const asks = r.delivery?.asks ?? 0;
    const lastError = privacyRefusal ?? designRefusal ?? why.join("; ");
    const planProblem = found.plan ?? null;
    // A follow-up run gets one re-ask, then its answer is stored as `unknown` (no no_report run, no decision card).
    if (asks < (followUp ? 1 : (engine.reasks ?? 2))) {
      const intent = r.delivery?.askIntent ?? { id: messageId(r.run, `report:${asks + 1}`), at: new Date(now).toISOString(), previousTurn: turn ? turnKey(turn) : null };
      if (!r.delivery?.askIntent) updateRun(engineState(engine), r.run, { delivery: { ...(r.delivery || {}), askIntent: intent } }, now);
      try {
        await deliverMessage(backend, r.backend, privacyRefusal ? sanitizeReask(r.run, privacyRefusal) : designRefusal ? designHandoverReask(r.run, designRefusal) : reask(r.run, planProblem, rejected, r.role), intent.id, Boolean(r.delivery?.askIntent));
      } catch (error) {
        const rejection = quotaRejection(r.provider, error, now, now, r.quotaRecoveries);
        if (!rejection) {
          const message = firstLine(error);
          engineState(engine).events.append({ kind: "collect.error", run: r.run, error: message }, now);
          out.push({ run: r.run, error: message });
          continue;
        }
        suspendRun(engine, r, rejection, turn);
        out.push({ run: r.run, to: "suspended", pool: rejection.pool });
        continue;
      }
      transition(engineState(engine), r.run, "running", { delivery: { ...(r.delivery || {}), asks: asks + 1, lastError, refusal: designRefusal ?? r.delivery?.refusal ?? null, checked, evidence: privacyRefusal ? (r.delivery?.evidence ?? []) : withEvidence(r, stale ? null : turn, now), askedAt: intent.at, failedTurn: intent.previousTurn, askIntent: null, idleObservedAt: null } }, now);
      out.push({ run: r.run, to: "running", ...(privacyRefusal ? { sanitize: asks + 1 } : { reask: asks + 1 }) });
    } else if (followUp) {
      const error = lastError || "no answer";
      transition(engineState(engine), r.run, "reported", { result: unknownReport(r.run, error), skills: await readSkills(engine, backend, r), delivery: { ...(r.delivery || {}), source: "none", path: null, at: new Date(now).toISOString(), text: "", checked, lastError: error } }, now);
      out.push({ run: r.run, to: "reported", source: "none", unknown: true });
    } else {
      transition(engineState(engine), r.run, "no_report", { blocking: undefined, note: `no report: ${lastError}`, skills: await readSkills(engine, backend, r), delivery: { ...(r.delivery || {}), checked, lastError, refusal: designRefusal ?? r.delivery?.refusal ?? null, evidence: privacyRefusal ? (r.delivery?.evidence ?? []) : withEvidence(r, stale ? null : turn, now) } }, now);
      out.push({ run: r.run, to: "no_report", checked });
    }
  }
  return out;
}

// The verifier timeout: a live verifier run (starting, running; a waiting one is skipped) older than verifier.timeoutMinutes since it
// started, not counting the time it waited (waitedMs), is archived on its backend and marked `lost` ("timed out"), so routing retries it within the budget or asks.
export async function verifierTimeouts(engine, runs) {
  const minutes = engine.config?.verifier?.timeoutMinutes ?? DEFAULT_VERIFIER_TIMEOUT_MINUTES;
  const now = engine.now();
  const out = [];
  for (const r of runs.filter((x) => x.role === "verifier" && ["starting", "running", "waiting"].includes(x.state))) {
    // A verifier waiting on the start hold has not started: its wait is not verifier time.
    if (r.state === "starting" && r.startIntent && String(r.note ?? "").startsWith("waiting: ")) continue;
    // A verifier waiting on a maintainer answer is not working: its wait does not count, and an earlier wait is subtracted.
    if (r.state === "waiting") continue;
    const since = Date.parse(r.times?.started || r.times?.starting || r.times?.admitted);
    if (!(now - since - (r.waitedMs ?? 0) >= minutes * 60_000)) continue;
    let note = `timed out after ${minutes} min`;
    const backend = engine.backends?.[r.backend?.kind];
    try {
      if (backend && r.backend?.agentId) await stopAgent(backend, r.backend, r);
    } catch (e) {
      note += ` (archive failed: ${firstLine(e)})`;
    }
    transition(engineState(engine), r.run, "lost", { note }, now);
    out.push({ run: r.run, to: "lost", note });
  }
  return out;
}


// Why a verifier or reviewer may not start for `job` ({ role, pr }) now (docs/architecture-v3 section 3), or null. One hold
// for every start path (fill, the reconcile re-create, resume). Both roles wait while the PR's implementer is in a turn
// or has events waiting (its handover is not final, and a start would share its worktree), and while the snapshot shows
// the PR red or CONFLICTING (the ci-red and conflict steps post the implementer's event later in the tick than reconcile
// and resume run). A verifier also waits for pending checks and for the reviewer gate; on a red head it gets
// { red: true, why }: the job is dropped (the implementer fixes the checks, and the next handover makes a new one).
// A PR the snapshot does not show is left to admit() for a reviewer. A verifier waits: reviewStep has not seen the PR
// yet, so its planned reviewers are not recorded (a verifier routed in the same tick as the PR's creation). The hold clears
// by itself once the snapshot shows the PR; openTarget drops the job if the PR is gone for good.
export function startHold(engine, snap, job) {
  const pr = snap?.prs?.find((p) => p.number === job.pr);
  const verifier = job.role === "verifier";
  if (!pr) return verifier && job.pr ? { why: `PR #${job.pr} is not in the snapshot yet` } : null;
  const head = shortSha(pr.headRefOid, 12);
  const ci = ciState(pr);
  if (verifier && ci === "red") return { red: true, why: `CI is red on head ${head}` };
  if (verifier && ci === "pending") return { why: `CI is still running on head ${head}` };
  const issue = engine.config?.branchPrefix ? issueFromBranch(engine.config.branchPrefix, pr.headRefName) : null;
  const b = issue && engine.dir ? readBinding(engine.state, issue) : null;
  if (b?.turn) return { why: `the implementer of #${issue} is in a ${b.turn.kind} turn` };
  if (b?.inbox?.length) return { why: `the implementer of #${issue} has ${b.inbox.length} event${b.inbox.length === 1 ? "" : "s"} waiting` };
  if (ci === "red") return { why: subscriptionOf(b?.wait)?.signal === "main-green" ? `CI is red only because main is red; waiting on main CI` : `CI is red on head ${head}; the implementer is sent to fix it` };
  if (pr.mergeable === "CONFLICTING") return { why: `PR #${pr.number} conflicts with the default branch; ${issue ? "the implementer is sent to sync it" : "outside APM, so nobody syncs it"}` };
  const gate = verifier && engine.dir ? reviewGate(engine.state, job.pr, issue, pr.isDraft) : null;
  if (gate) return { why: `reviewer gate: ${gate}` };
  return null;
}

export const VERIFIER_MISMATCH_STALL_PREFIX = "verifier-mismatch:pr-";
export const verifierMismatchStallKey = (pr) => `${VERIFIER_MISMATCH_STALL_PREFIX}${pr}`;

// Reads the live PR head SHA from GitHub when a gh client is available.
// Returns { ok: true, head } or { ok: false, error, missing? }.
export function livePrHead(gh, pr) {
  if (!gh || !pr) return { ok: false, missing: true, error: "no gh client" };
  try {
    const view = gh.json("pr", "view", String(pr), "--json", "headRefOid");
    if (view && typeof view.then === "function") {
      view.catch((e) => ignore("async gh.json not supported synchronously", e));
      return { ok: false, error: "live PR head unavailable" };
    }
    if (view == null) return { ok: false, missing: true, error: "live PR head unavailable" };
    const head = view?.headRefOid ?? null;
    if (!head) return { ok: false, error: "live PR head unavailable" };
    return { ok: true, head };
  } catch (e) {
    return { ok: false, error: firstLine(e?.stderr || e?.message || e) };
  }
}

// Reconciles a verifier run's admission targetHead, reported result.head, and live PR head before exposing
// an actionable pass. Preserves targetHead and reportedHead for audit; returns reconciliation metadata.
export function reconcileVerifierHead(run, { liveHead = null, snapshotHead = null, liveError = null, now = Date.now() } = {}) {
  const targetHead = run?.targetHead ?? null;
  const reportedHead = run?.result?.head ?? null;
  const resolvedLive = liveHead ?? snapshotHead ?? null;
  const at = new Date(now).toISOString();
  if (run?.result?.status === "failed") {
    if (resolvedLive && ((targetHead && targetHead !== resolvedLive) || (reportedHead && reportedHead !== resolvedLive))) {
      return { status: "mismatch", reason: "head-moved-during-verification", targetHead, reportedHead, liveHead: resolvedLive, at };
    }
    return { status: "ok", reason: null, targetHead, reportedHead, liveHead: resolvedLive, at };
  }
  if (liveError) {
    return { status: "mismatch", reason: "live-head-unreadable", targetHead, reportedHead, liveHead: null, error: liveError, at };
  }
  if (!reportedHead) {
    return { status: "mismatch", reason: "missing-reported-head", targetHead, reportedHead: null, liveHead: resolvedLive, at };
  }
  if (targetHead && targetHead !== reportedHead && resolvedLive && reportedHead === resolvedLive) {
    return { status: "mismatch", reason: "stale-target-head", targetHead, reportedHead, liveHead: resolvedLive, at };
  }
  if (resolvedLive && reportedHead !== resolvedLive) {
    return { status: "mismatch", reason: "head-moved-during-verification", targetHead, reportedHead, liveHead: resolvedLive, at };
  }
  if (targetHead && targetHead !== reportedHead) {
    return { status: "mismatch", reason: "target-reported-mismatch", targetHead, reportedHead, liveHead: resolvedLive, at };
  }
  return { status: "ok", reason: null, targetHead, reportedHead, liveHead: resolvedLive, at };
}

// Routes a verifier `pass` run through head reconciliation. Returns `{ handled: false }` when consistent (clearing any
// open mismatch stall), or `{ handled: true, next, job, refreshSnapshot, reconciliation }` on mismatch.
export function routeVerifierReconciliation(engine, r, runs, snap, now) {
  const pr = r.ref?.pr ?? r.result?.pr ?? null;
  const issue = r.ref?.issue ?? r.result?.issue ?? null;
  const snapPr = pr ? snap?.prs?.find((p) => p.number === pr) ?? null : null;
  const live = !r.reconciliation && pr && engine.gh ? livePrHead(engine.gh, pr) : null;
  const rec = r.reconciliation ?? reconcileVerifierHead(r, { liveHead: live?.ok ? live.head : null, snapshotHead: snapPr?.headRefOid ?? null, now });
  if (rec.status !== "mismatch") {
    if (pr) clearStall(engine.state, verifierMismatchStallKey(pr), now, "verifier head reconciled");
    return { handled: false };
  }
  if (!r.reconciliation) {
    engineState(engine).events.append({
      kind: "verifier.head_mismatch", run: r.run, pr,
      targetHead: rec.targetHead ?? null, reportedHead: rec.reportedHead ?? null, liveHead: rec.liveHead ?? null, reason: rec.reason ?? null,
    }, now);
  }
  const liveHead = rec.liveHead ?? null;
  const alreadyReconciled = Boolean(liveHead && runs.some((x) =>
    x.role === "verifier" && (x.ref?.pr ?? x.result?.pr) === pr && (
      (x.startedBy?.cause?.startsWith("reconcile:") && x.startedBy.cause.endsWith(`:${liveHead}`))
      || (x.run !== r.run && x.reconciliation?.status === "mismatch" && x.reconciliation?.liveHead === liveHead)
    )));
  if (!liveHead || alreadyReconciled) {
    const shortHead = (s) => shortSha(s, 12) || "none";
    recordStall(engine.state, {
      key: verifierMismatchStallKey(pr), kind: "verifier", role: "verifier", issue, pr, run: r.run,
      provider: r.provider ?? null, model: r.model ?? null,
      reason: !liveHead
        ? `verifier run ${r.run} could not reconcile live head for PR #${pr} (${rec.error ?? rec.reason})`
        : `verifier head mismatch persisted on PR #${pr} head ${shortHead(liveHead)} (target ${shortHead(rec.targetHead)}, reported ${shortHead(rec.reportedHead)})`,
      retry: { job: { role: "verifier", issue, pr, cause: `reconcile-retry:${r.run}:${liveHead ?? "unknown"}` } },
    }, now);
    return { handled: true, next: "stall", job: null, refreshSnapshot: false, reconciliation: rec };
  }
  const gates = runtimeGates(engine.store ?? null);
  const paused = Boolean(gates.paused.all) || pausedWork(engine.store ?? null).some((p) => (issue && p.issue === issue) || (pr && p.pr === pr));
  const held = gates.held.some((h) => (issue && h.issue === issue) || (pr && h.pr === pr));
  const snapIssue = issue ? snap?.issues?.find((i) => i.number === issue) ?? null : null;
  const blockedByPr = Boolean(snapPr && (snapPr.isDraft || hasManualLabel(snapPr))) || Boolean(snapIssue && hasManualLabel(snapIssue)) || Boolean(snap && pr && !snapPr);
  const hasLive = runs.some((x) => x.run !== r.run && x.role === "verifier" && x.ref?.pr === pr && [...ACTIVE_STATES, ...OPEN_STATES].includes(x.state));
  const job = !paused && !held && !blockedByPr && !hasLive && pr ? { role: "verifier", issue, pr, cause: `reconcile:${r.run}:${liveHead}` } : null;
  return { handled: true, next: job ? "reconcile" : "none", job, refreshSnapshot: true, reconciliation: rec };
}

export function cancelStaleVerifierLaunch(engine, record, targetPr, now, { rateLimited = false } = {}) {
  if (record.role !== "verifier" || !record.ref?.pr || !targetPr?.headRefOid || rateLimited || !engine.gh) return null;
  const live = livePrHead(engine.gh, record.ref.pr);
  if (!live.ok || live.head === targetPr.headRefOid) return null;
  const reason = `snapshot head ${shortSha(targetPr.headRefOid, 12)} lags live head ${shortSha(live.head, 12)}`;
  return cancelByEngine(engine, record, { reason, now });
}

export function recordPublishReconciliation(engine, r, res, now) {
  const rec = res?.reconciliation ?? null;
  if (rec?.status === "mismatch") {
    engineState(engine).events.append({
      kind: "verifier.head_mismatch", run: r.run, pr: r.ref?.pr ?? r.result?.pr ?? null,
      targetHead: rec.targetHead ?? null, reportedHead: rec.reportedHead ?? null, liveHead: rec.liveHead ?? null, reason: rec.reason ?? null,
    }, now);
  }
  return rec ? { reconciliation: rec } : {};
}

// Pre-start live-head check before creating a verifier agent in fill(): if the snapshot lags the live PR head,
// refreshes the snapshot when possible and reports whether the start must be deferred.
export async function checkVerifierStartHead(engine, job, pr, snap, { rateLimited = false } = {}) {
  if (job.role !== "verifier" || !job.pr || !pr?.headRefOid || rateLimited || !engine.gh) return { snap, pr, defer: null };
  const live = livePrHead(engine.gh, job.pr);
  if (!live.ok || live.head === pr.headRefOid) return { snap, pr, defer: null };
  let nextSnap = snap;
  let nextPr = pr;
  if (engine.github?.refresh) {
    try {
      // The live head differs from the snapshot's: the cache is known stale, so the read must not return it again.
      nextSnap = await engine.github.refresh({ force: true });
      nextPr = nextSnap?.prs?.find((p) => p.number === job.pr) ?? null;
    } catch (e) {
      ignore("stale snapshot refresh failed before verifier start", e);
    }
  }
  if (!nextPr || nextPr.headRefOid !== live.head) {
    return { snap: nextSnap, pr: nextPr, defer: `snapshot head ${shortSha(nextPr?.headRefOid, 12)} lags live head ${shortSha(live.head, 12)}` };
  }
  return { snap: nextSnap, pr: nextPr, defer: null };
}

// A waiting verifier against the PR's live head (one gh read): a run whose target is not the live head is cancelled; a
// snapshot that lags the live head makes the run wait for a refresh. Null: the live head is unknown or agrees.
function staleLiveHead(engine, run, pr, now) {
  const live = livePrHead(engine.gh, run.ref.pr);
  if (!live.ok) return null;
  if (!run.targetHead || live.head !== run.targetHead) {
    const reason = !run.targetHead
      ? `its target PR head could not be verified while it waited to start (live head ${shortSha(live.head, 12)})`
      : `the live PR head moved to ${shortSha(live.head, 12)} while it waited to start`;
    cancelByEngine(engine, run, { reason, now });
    return { why: reason, stale: true, refresh: true, liveHead: live.head };
  }
  if (!pr?.headRefOid || live.head === pr.headRefOid) return null;
  const reason = `snapshot head ${shortSha(pr.headRefOid, 12)} lags live head ${shortSha(live.head, 12)}`;
  if (run.note !== `waiting: ${reason}`) updateRun(engineState(engine), run.run, { note: `waiting: ${reason}` }, now);
  return { why: reason, staleSnapshot: true, refresh: true, liveHead: live.head };
}

// Whether a verifier or reviewer run waiting to be created (reconcile's re-create, resume) is held: the hold's reason is
// then its note (`waiting: <why>`). Without a snapshot it waits too (the hold reads the PR from it). A red head is the
// verifier's own business (stopRedVerifiers), not a wait. A verifier whose hold lifted on a PR head other than the one it
// was made for is cancelled (and counts as held): pendingReviewJobs makes a fresh one for the current head.
export function heldRun(engine, snap, run, now, { rateLimited = false } = {}) {
  if (run.role !== "verifier" && run.role !== "reviewer") return null;
  const held = snap ? startHold(engine, snap, { role: run.role, pr: run.ref?.pr }) : { why: "no GitHub snapshot this tick" };
  if (held && !held.red) {
    if (run.note !== `waiting: ${held.why}`) updateRun(engineState(engine), run.run, { note: `waiting: ${held.why}` }, now);
    return held;
  }
  const pr = snap?.prs?.find((p) => p.number === run.ref?.pr);
  if (run.role === "verifier" && run.ref?.pr && !rateLimited && engine.gh) {
    const stale = staleLiveHead(engine, run, pr, now);
    if (stale) return stale;
  }
  return cancelMovedHead(engine, run, pr, now);
}

// A run whose target is not the PR's head in the snapshot is cancelled (a reviewer is retargeted to the new head).
function cancelMovedHead(engine, run, pr, now) {
  const targetHead = run.role === "reviewer" ? reviewerHeadOf(run) : (run.targetHead ?? null);
  if (!pr?.headRefOid || (targetHead && pr.headRefOid === targetHead)) return null;
  const reason = !targetHead
    ? `its target PR head could not be verified while it waited to start (current head ${shortSha(pr.headRefOid, 12)})`
    : `the PR head moved to ${shortSha(pr.headRefOid, 12)} while it waited to start`;
  cancelByEngine(engine, run, { reason, now });
  if (run.role === "reviewer") retargetReviewer(engine.state, pr.number, run, pr.headRefOid);
  return { why: reason, stale: true };
}

// A live verifier on a head whose checks turned red is stopped: its verdict could not merge that head, and the
// implementer's ci-fix makes a new one. The agent is archived and the run cancelled.
export async function stopRedVerifiers(engine, snap, runs) {
  if (!snap) return [];
  const now = engine.now();
  const out = [];
  for (const r of runs.filter((x) => x.role === "verifier" && [...ACTIVE_STATES, "suspended"].includes(x.state) && x.ref?.pr)) {
    const pr = snap.prs.find((p) => p.number === r.ref.pr);
    if (!pr || (r.targetHead && r.targetHead !== pr.headRefOid) || ciState(pr) !== "red") continue;
    const reason = `CI is red on head ${shortSha(pr.headRefOid, 12)}`;
    let note = `stopped by the engine: ${reason}`;
    const backend = engine.backends?.[r.backend?.kind];
    if (backend && hasHandle(r.backend)) ({ note } = await stopForCancel(backend, r.backend, r, note));
    cancelByEngine(engine, r, { reason, note, now });
    out.push({ run: r.run, pr: r.ref.pr, reason });
  }
  return out;
}

// "Every PendingReview PR has a verdict for its head or a live verifier run": verifier jobs for the open, non-draft
// PRs in PendingReview (the PR's label, or its agent issue's) that have neither. A PR is left alone when:
//   - a verifier run for it is live or still being delivered (queued .. published);
//   - a verifier run or a trusted report completed a verification of its current head (pass, fail, needs-user);
//   - a verifier job for it is already queued (`pending`: queued and routed jobs);
//   - its newest verifier run, admitted after the head commit, was routed to a decision: the supervisor decides.
// snap: the tick's snapshot; runs: the registry; pending: jobs already queued or routed this tick.
export function pendingReviewJobs(engine, snap, runs, pending = []) {
  if (!snap) return [];
  const prefix = engine.config?.branchPrefix || "";
  const jobs = [];
  const mergedByEngine = mergedChecker(engine.state, engine.now?.());
  const askSettled = askSettledOf(engine.state);
  const askOpen = askOpenOf(engine.state);
  for (const pr of snap.prs || []) {
    if (pr.isDraft || !pr.headRefOid) continue;
    const n = prefix && pr.headRefName?.startsWith(prefix) ? Number(pr.headRefName.slice(prefix.length)) || null : null;
    // A PR outside the branch scheme that closes exactly one open issue is linked to it (link.mjs): it gets a verifier once
    // it is in PendingReview or approved, so an approval is never merge-eligible without a verdict.
    const link = n ? null : prLink(pr, snap, engine.config);
    const issue = n ? (snap.issues || []).find((i) => i.number === n) : null;
    const linked = link?.via === "closes" ? (snap.issues || []).find((i) => i.number === link.issue) : null;
    if (hasManualLabel(pr) || (issue && hasManualLabel(issue)) || (linked && hasManualLabel(linked))) continue;
    const held = engine.store ? runtimeGates(engine.store).held : [];
    if (held.some((h) => (h.pr && h.pr === pr.number) || (n && h.issue === n) || (linked && h.issue === linked.number))) continue;
    const inReview = labelNames(pr).includes("PendingReview") || (issue && labelNames(issue).includes("PendingReview")) || (linked && labelNames(linked).includes("PendingReview"));
    if (!inReview && !(linked && latestApproval(pr, engine.config))) continue;
    const mine = runs.filter((r) => r.role === "verifier" && r.ref?.pr === pr.number);
    // A verifier subscribed (waits.mjs): it starts again when its signal holds. A new head gets its own verifier, which ends the wait.
    if (mine.some((r) => r.wait && (!r.wait.head || r.wait.head === pr.headRefOid))) continue;
    if (mine.some((r) => [...ACTIVE_STATES, ...OPEN_STATES].includes(r.state))) continue;
    if (mine.some((r) => r.result?.head === pr.headRefOid && COMPLETED.includes(r.result.status) && r.reconciliation?.status !== "mismatch" && !(r.result.status === "needs-user" && askSettled?.(r.run)))) continue;
    if (engine.state && readStalls(engine.state).some((s) => s.key === verifierMismatchStallKey(pr.number))) continue;
    if (pending.some((j) => j.role === "verifier" && j.pr === pr.number)) continue;
    // The engine's own sync of the approved head (GitHub's clean merge with the default branch) inherits its verdict.
    // Also while GitHub's new head is not yet confirmed (the merge step reads it next): a non-sync head then gets its verifier.
    const sync = (engine.merges ?? (engine.dir ? readMerges(engine.state) : {}))[String(pr.number)];
    // A waived verdict ("approved without a verdict", e.g. Manual) is not inherited: if a verdict is required again, the verifier starts.
    const inherits = Boolean(sync?.verdict) && sync.verdict !== WAIVED_VERDICT;
    const needsVerdict = !n && closesOpenIssue(pr, snap, engine.config);
    if ((syncOf(sync, pr) && (inherits || !needsVerdict)) || (sync?.awaiting && sync.from !== pr.headRefOid)) continue;
    const latest = [...mine].sort((a, b) => String(a.times?.admitted).localeCompare(String(b.times?.admitted))).at(-1);
    const stalledRoute = latest?.routed?.next === "decision" || latest?.routed?.next === "stall";
    const obsoleteOrUnverifiable = Boolean(
      (latest?.targetHead && latest.targetHead !== pr.headRefOid) ||
      (!latest?.targetHead && (latest?.suspension || /head changed or cannot be verified|unverifiable/i.test(String(latest?.note ?? "")))),
    );
    if (stalledRoute && !obsoleteOrUnverifiable && (!pr.headAt || String(latest.times?.admitted) > pr.headAt)) continue;
    const items = pr.complete === false && engine.gh?.issueItems ? engine.gh.issueItems(pr.number) : pr.comments || [];
    // A needs-user whose card is settled (the maintainer answered) is no verdict: the verifier runs again.
    const verdict = verdictInfoFor(items, pr.headRefOid, engine.config);
    if (verdict && !(verdict.status === "needs-user" && askSettled?.(verdict.run))) continue;
    // A legacy question without a head still waits for the maintainer while its card is open.
    if (!verdict && askOpen?.(pr.number, pr.headRefOid)) continue;
    if (startHold(engine, snap, { role: "verifier", pr: pr.number })) continue;
    // The snapshot can predate the engine's own merge of this PR (same tick, merge step first): it merged, so no verifier.
    if (mergedByEngine(pr.number)) continue;
    jobs.push({ role: "verifier", issue: n, pr: pr.number, cause: "pending-review" });
  }
  return jobs;
}
