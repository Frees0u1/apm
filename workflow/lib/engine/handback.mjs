// A PR with no implementer agent that APM ever started (a maintainer wrote it in Manual mode and handed it back) gets a
// turn: a verifier fail, a red CI, a conflict or maintainer feedback. The engine starts no agent for it by itself. It
// opens one maintainer-only ask card per issue: "start a new agent" or "I do it myself" (Manual again). asks.mjs carries
// the answer out; tick.mjs dispatchTurns holds the events while the card is open (spec: workflow/spec/engine.md).
import { hasManualLabel, marker } from "../protocol.mjs";
import { allDecisions, dismissDecisions, markApplied, markStep, readDecision, requestDecision } from "./decisions.mjs";
import { approveReplacement, dropStale, eventFromJob, planTurn, postEvent, readBinding, sourceOf } from "./implementers.mjs";
import { hasHandle, listRuns } from "./runs.mjs";
import { engineState } from "./state/index.mjs";

export const HANDBACK_ROLE = "handback";
export const isHandbackCard = (d) => d.kind === "ask" && d.context?.role === HANDBACK_ROLE;
export const handbackKey = (issue, firstEvent) => `ask:handback:issue-${issue}@${firstEvent}`;

const firstLine = (text) => {
  const s = String(text ?? "").split("\n").find((l) => l.trim()) ?? "";
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 100 ? `${t.slice(0, 99)}…` : t;
};

// Whether the issue's next turn needs the maintainer's consent for a new agent: the binding has no agent, the engine never
// began a turn or bound a session on it, no approval stands, and no implementer run of the issue ever had an agent handle
// (an orphan record has none). An issue the engine started never needs it.
export function needsHandbackConsent(b, runs = []) {
  if (!b || b.agent?.agentId || b.replaceApproved) return false;
  if ((b.history ?? []).some((h) => h.what === "bind" || h.what === "turn")) return false;
  return !runs.some((r) => r.role === "implementer" && r.ref?.issue === b.issue && hasHandle(r.backend));
}

// Opens the card for the waiting events (once per issue while one is open). Returns the decision.
export function holdForHandback(engine, b, prObj, events, now = engine.now()) {
  const st = engineState(engine);
  // An answered card not yet applied still stands: a failed apply is retried next tick, and no second card opens.
  const open = allDecisions(st).find((d) => isHandbackCard(d) && d.ref?.issue === b.issue && ["open", "answered"].includes(d.status));
  if (open) return open;
  const list = events.map((e) => `- ${e.kind} (${e.source}): ${firstLine(e.text) || "no text"}`).join("\n");
  const pr = prObj?.number ?? b.pr ?? null;
  const { decision } = requestDecision(st, {
    kind: "ask", key: handbackKey(b.issue, events[0].key), target: `issue-${b.issue}`, ref: { issue: b.issue, pr }, maintainerOnly: true,
    question: `${pr ? `PR #${pr}` : `Issue #${b.issue}`} was handed back and has no implementer agent from APM. These events wait:\n${list}\nWho takes them?`,
    options: [
      { id: "new", label: "Start a new agent", effect: `a new implementer agent takes the waiting events of #${b.issue} on its next turn` },
      { id: "manual", label: "I do it myself", effect: `adds Manual to #${b.issue} and drops the waiting events; no agent starts` },
    ],
    context: { role: HANDBACK_ROLE, issue: b.issue, pr, events: events.map((e) => e.key) },
  }, now);
  return decision;
}

// dispatchTurns: whether the waiting events of binding b are held for the maintainer. Opens the card (a dry run only says
// so in out.refused). Not for a PR or issue that is Manual (admit refuses those itself), nor without an open PR.
export function handbackHold(engine, snap, out, b, prObj, plan, now) {
  if (!needsHandbackConsent(b, listRuns(engineState(engine)))) return false;
  // No snapshot: fail closed for a PR-bound binding (no card, no agent); the card opens once the snapshot shows the open PR.
  if (!snap) return Boolean(b.pr);
  if (!prObj || hasManualLabel(prObj) || hasManualLabel(snap.issues.find((i) => i.number === b.issue))) return false;
  if (engine.dryRun) out.refused.push({ job: { role: "implementer", issue: b.issue, pr: prObj.number, phase: plan.kind }, reasons: ["handback: no implementer agent from APM; a new one needs the maintainer"] });
  else holdForHandback(engine, b, prObj, plan.events, now);
  return true;
}

// fill: posts a queued implementer job as an inbox event. A maintainer's own `apm-flow start implementer` is consent to a
// new agent (an agent's start is not).
export function postQueuedEvent(engine, job, now) {
  postEvent(engine.state, job.issue, eventFromJob(job), now);
  if (engine.dryRun || job.role !== "implementer" || !String(job.cause ?? "").startsWith("start") || sourceOf(job) !== "maintainer") return;
  approveReplacement(engine.state, job.issue, "maintainer", now);
  // The consent answers the open card now, so the same tick sends the turn.
  dismissDecisions(engineState(engine), (d) => isHandbackCard(d) && d.ref?.issue === job.issue, "a maintainer started an agent", now);
}

// Dismisses the open cards whose situation is gone: its events no longer wait, the issue or PR is Manual, or either closed.
export function dismissHandbackCards(engine, snap, now = engine.now()) {
  if (!snap) return [];
  const runs = listRuns(engineState(engine));
  return dismissDecisions(engineState(engine), (d) => {
    if (!isHandbackCard(d)) return false;
    const issue = snap.issues.find((i) => i.number === d.ref?.issue);
    if (!issue || hasManualLabel(issue)) return true;
    const pr = d.ref?.pr ? snap.prs.find((p) => p.number === d.ref.pr) : null;
    if (d.ref?.pr && (!pr || hasManualLabel(pr))) return true;
    const b = readBinding(engine.state, d.ref.issue);
    if (!needsHandbackConsent(b, runs)) return true; // consent stands (a start, a retry, a bound agent)
    const waiting = new Set((b ? planTurn(b, pr?.headRefOid ?? null).events : []).map((e) => e.key));
    return !(d.context?.events ?? []).some((k) => waiting.has(k));
  }, "the handed-back events no longer wait, consent stands, or the work is Manual or closed", now);
}

// Carries out an answered card, each step recorded so a retry repeats none: comment, then (manual) the label and the drop,
// or (new) the approval. A comment posted before a crash is found again, never posted twice.
export async function applyHandbackAnswer(engine, gh, d, o, now) {
  const st = engineState(engine);
  const issue = d.context.issue;
  const done = new Set(d.answer.steps ?? []);
  const by = d.answer.by || "the maintainer";
  if (!done.has("comment")) {
    const note = d.answer.note ? `\n\n> ${String(d.answer.note).trim().replace(/\n/g, "\n> ")}` : "";
    const text = `${marker("decision")}\nMaintainer decision ${d.id} (by ${by}): ${o.label} — ${o.effect}.${note}\n`;
    if (!gh.issueItems(issue).some((c) => (c.body || "").includes(`Maintainer decision ${d.id} `) && /^\s*<!--\s*apm:decision\s*-->/.test(c.body || ""))) gh.comment(issue, text);
    markStep(st, d.id, "comment", now);
  }
  const steps = new Set(readDecision(st, d.id)?.answer?.steps ?? []);
  if (o.id === "manual") {
    if (!steps.has("label")) {
      gh.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${issue}/labels`, "-f", "labels[]=Manual");
      markStep(st, d.id, "label", now);
    }
    if (!steps.has("drop")) {
      const keys = (readBinding(engine.state, issue)?.inbox ?? []).map((e) => e.key);
      dropStale(engine.state, issue, keys, now);
      markStep(st, d.id, "drop", now);
    }
  } else if (o.id === "new" && !steps.has("approve")) {
    approveReplacement(engine.state, issue, by, now);
    markStep(st, d.id, "approve", now);
  }
  markApplied(st, d.id, o.id, now);
}
