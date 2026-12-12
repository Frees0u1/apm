// A worker's question to the maintainer as a decision (kind needs-user), and what the engine does with the answer.
//   openNeedsUserDecision  route() calls it for a routed needs-user report of an implementer, planner or verifier: one
//                          maintainer-only decision per run, with the report's options (else Reply / Keep it Blocked).
//                          A newer question on the same target supersedes the older card (decisions.mjs).
//   answerStep             a tick step, after the drop step. For every answered needs-user decision: post the
//                          `<!-- apm:decision -->` comment, lift the Blocked label the engine set, wake the worker once.
//                          Each sub-step is recorded on the decision (markStep) once done, so a retry after a failure
//                          never repeats one. Answering `blocked` only posts the comment.
//   closeAsks              a card whose issue or PR has closed is dismissed.
import { isMaintainer, issueFromBranch, marker, STATES } from "../protocol.mjs";
import { ASK_ROLES } from "../report.mjs";
import { allDecisions, dismissDecisions, markApplied, markStep, recommend, requestDecision } from "./decisions.mjs";
import { mergerOf } from "./merge.mjs";
import { postEvent, readBinding } from "./implementers.mjs";
import { appendEvent } from "./store.mjs";

const KEEP = "blocked";
const REPLY = "reply";
const ENGINE_BLOCKED = /<!--\s*apm:engine-blocked\s*-->/;
const MANUAL_BLOCKED = /<!--\s*apm:blocked\s*-->/;

// Whether a maintainer gave the answer: not an agent, and a login among the maintainers (else, with none configured, not the overseer).
export const authorizedMaintainer = (engine, answer) => {
  if (!answer || answer.fromAgent === true) return false;
  const maintainers = engine.config?.maintainers ?? [];
  return maintainers.length ? isMaintainer(answer.by, maintainers) : Boolean(answer.by && !/^overseer(?::|$)/i.test(answer.by));
};

// The decision a needs-user report opens (null for a role or status that asks nothing). Returns the decision.
export function openNeedsUserDecision(engine, run, res, now = engine.now()) {
  if (res.status !== "needs-user" || !ASK_ROLES.includes(res.role)) return null;
  const issue = run.ref?.issue ?? res.issue ?? null;
  const pr = run.ref?.pr ?? res.pr ?? null;
  const target = issue ? `issue-${issue}` : pr ? `pr-${pr}` : null;
  if (!target) return null;
  const options = res.options?.length
    ? res.options.map((o) => ({ id: o.id, label: o.label, effect: o.does }))
    : [
      { id: REPLY, label: "Reply", needsNote: true, effect: "your answer (the note) is posted on the work and the worker goes on with it" },
      { id: KEEP, label: "Keep it Blocked", effect: "nothing changes: the work stays Blocked until you decide" },
    ];
  const { decision, created } = requestDecision(engine.dir, {
    kind: "needs-user", key: `needs-user:${run.run}`, target, ref: { issue, pr }, run: run.run, maintainerOnly: true,
    question: res.needs, options, context: { role: res.role, run: run.run, issue, pr },
  }, now);
  if (created && res.recommend) recommend(engine.dir, decision.id, res.recommend, { why: `the ${res.role} recommends it`, by: res.role, now });
  return decision;
}

// Dismisses the open cards whose issue or PR is no longer open in the snapshot.
export function closeAsks(engine, snap, now = engine.now()) {
  if (!snap) return [];
  const open = (t) => (t.startsWith("issue-") ? snap.issues.some((i) => `issue-${i.number}` === t) : snap.prs.some((p) => `pr-${p.number}` === t));
  return dismissDecisions(engine.dir, (d) => d.kind === "needs-user" && !open(d.target), "the work closed", now);
}

const wording = (d, o) => {
  const by = d.answer.by || "the maintainer";
  const note = d.answer.note ? `\n\n> ${String(d.answer.note).trim().replace(/\n/g, "\n> ")}` : "";
  return `${marker("decision")}\nMaintainer decision ${d.id} (by ${by}): ${o.label}${o.effect ? ` — ${o.effect}` : ""}.${note}\n`;
};

const answerText = (d, o) => `The maintainer answered your question (decision ${d.id}): ${o.label}${d.answer.note ? `. Their note: ${d.answer.note}` : ""}. Read the decision comment on GitHub and continue from there.`;

// Whether the Blocked on this issue is one the engine set: it carries an engine-blocked note and no note a person wrote.
function engineBlocked(items) {
  const notes = items.filter((c) => MANUAL_BLOCKED.test(c.body || ""));
  return notes.some((c) => ENGINE_BLOCKED.test(c.body || "")) && notes.every((c) => ENGINE_BLOCKED.test(c.body || ""));
}

// Carries out the answers. Returns the jobs to start (a planner or verifier woken by an answer).
export async function answerStep(engine, snap) {
  if (engine.dryRun) return [];
  const jobs = [];
  closeAsks(engine, snap);
  for (const d of allDecisions(engine.dir).filter((x) => x.kind === "needs-user" && x.status === "answered")) {
    const now = engine.now();
    // An answer that is not a maintainer's never reaches here: route() marks it rejected-unauthorized.
    const o = d.options.find((x) => x.id === d.answer.option);
    if (!o) {
      markApplied(engine.dir, d.id, "ignored", now);
      continue;
    }
    const done = new Set(d.answer.steps ?? []);
    const step = (name) => !done.has(name);
    const ctx = d.context ?? {};
    const issue = ctx.issue ?? d.ref?.issue ?? null;
    const pr = ctx.pr ?? d.ref?.pr ?? null;
    const asked = ctx.role ?? "implementer";
    const keep = o.id === KEEP;
    try {
      const gh = await mergerOf(engine);
      const where = asked === "verifier" && pr ? pr : issue ?? pr;
      if (step("comment")) {
        // A comment posted before a crash is found again, never posted twice.
        const posted = gh.issueItems(where).some((c) => (c.body || "").includes(`Maintainer decision ${d.id} `) && /^\s*<!--\s*apm:decision\s*-->/.test(c.body || ""));
        if (!posted) gh.comment(where, wording(d, o));
        markStep(engine.dir, d.id, "comment", now);
      }
      const linked = snap?.prs.find((p) => p.number === pr || (issue && engine.config?.branchPrefix && issueFromBranch(engine.config.branchPrefix, p.headRefName ?? "") === issue)) ?? null;
      if (!keep && issue && asked !== "verifier" && step("unblock")) {
        const i = gh.json("api", `repos/{owner}/{repo}/issues/${issue}`);
        const blocked = (i?.labels || []).some((l) => (l.name ?? l) === "Blocked");
        if (i?.state === "open" && blocked && engineBlocked(gh.issueItems(issue))) {
          gh.setState(issue, STATES, linked ? (linked.isDraft ? "PendingDesign" : "PendingReview") : engine.config?.board?.unblockTo ?? "PendingPick");
        }
        markStep(engine.dir, d.id, "unblock", now);
      }
      if (!keep && step("wake")) {
        if (issue && readBinding(engine.dir, issue)) {
          postEvent(engine.dir, issue, { key: `decision:${d.id}`, kind: linked || pr ? "revise" : "implement", source: "maintainer", pr: linked?.number ?? pr, text: answerText(d, o) }, now);
        } else if (asked === "verifier" && pr) jobs.push({ role: "verifier", issue, pr, cause: `decision:${d.id}` });
        else if (asked === "planner" && issue) jobs.push({ role: "planner", issue, phase: "plan", cause: `decision:${d.id}` });
        markStep(engine.dir, d.id, "wake", now);
      }
      markApplied(engine.dir, d.id, o.id, now);
    } catch (e) {
      // The steps done stay recorded; the rest is tried again next tick.
      appendEvent(engine.dir, { kind: "decision.apply-error", id: d.id, error: String(e?.message || e).split("\n")[0] }, now);
    }
  }
  return jobs;
}
