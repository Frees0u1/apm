// A Blocked issue the engine has no record for: a person set the label, or the record is gone (an old doctor run). It
// gets one maintainer-only `ask` card (kind ask, key blocked:<issue>, context.unexplained) listing what is known, with
// Unblock, Reply and Drop; asks.mjs carries the answer out. `unexplainedBlocked` is also what `apm-flow doctor` lists.
// An open Blocked issue is explained by any of: a Manual label; an open or just answered decision on it or its PR; a
// stall; a run that owns it or whose report is still being delivered; a turn or event waiting in its bound session or a
// queued job; a pause; or a quota cause (ops.mjs restores it).
import { issueFromBranch, STATES } from "../protocol.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { quotaBlocked } from "../ops.mjs";
import { allDecisions, dismissDecisions, requestDecision } from "./decisions.mjs";
import { readDrops } from "./drop.mjs";
import { readBinding } from "./implementers.mjs";
import { listRuns, OPEN_STATES, OWNING_STATES } from "./runs.mjs";
import { filesState } from "./state/index.mjs";
import { readStalls } from "./stalls.mjs";
import { engineState , stateOf } from "./state/index.mjs";
import { readQueue } from "./store.mjs";

// The issues the last tick found unexplained: the snapshot is taken at the start of a tick, so what the engine itself
// changed on GitHub during that tick (an answer's unblock, a drop, a reply that is about to start a run) is not in it.
// A card opens only for an issue still unexplained in the next tick's fresh snapshot.

const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));
const KEY = (n) => `blocked:${n}`;
const OWN = (d) => String(d.key ?? "").startsWith("blocked:");
const BLOCKER_NOTE = /<!--\s*apm:blocked\s*-->/;
const ENGINE_NOTE = /<!--\s*apm:engine-blocked\s*-->/;

// The open issues (REST or snapshot shape) that are Blocked with nothing on the engine's side explaining it.
// `since`: when the issues were read. A decision answered, applied or dismissed since then changed the issue after the
// read (an unblock, a drop), so the read is stale for it and it explains the issue.
export function unexplainedBlocked({ config, issues, prs = [], dir, state = filesState(dir), store = null, now = Date.now(), since = NaN }) {
  const runs = listRuns(dir);
  const stalls = readStalls(state);
  const queue = [...readQueue(dir).map((q) => q.job ?? {}), ...readDrops(state)];
  const closedAt = (d) => Math.max(...[d.answer?.at, d.answer?.applied?.at, d.dismissed?.at].map((t) => Date.parse(t ?? "")).filter((t) => t >= 0), -1);
  const decisions = allDecisions(stateOf(dir)).filter((d) => (["open", "answered"].includes(d.status) && !OWN(d)) || closedAt(d) >= since);
  const paused = store ? pausedWork(store) : [];
  return issues.filter((i) => {
    const labels = names(i);
    if (!labels.includes("Blocked") || labels.includes("Manual")) return false;
    const pr = prs.find((p) => issueFromBranch(config.branchPrefix, p.headRefName) === i.number)?.number ?? null;
    const mine = (x) => x.issue === i.number || (pr != null && x.pr === pr);
    if (paused.some((p) => p.issue === i.number)) return false;
    if (stalls.some(mine)) return false;
    if (decisions.some((d) => mine(d.ref ?? {}))) return false;
    // Work about to start or end: a turn or an event waiting in the bound session, a queued job, a drop to carry out.
    const b = readBinding(state, i.number);
    if (b?.turn || b?.inbox?.length || queue.some((j) => mine({ issue: j.issue ?? null, pr: j.pr ?? null }))) return false;
    const issueRuns = runs.filter((r) => mine(r.ref ?? {}));
    if (issueRuns.some((r) => [...OWNING_STATES, ...OPEN_STATES].includes(r.state))) return false;
    return !quotaBlocked(issueRuns.filter((r) => r.ref?.issue === i.number), now);
  });
}

// What is known about the issue, in one sentence: its labels, its PR and the newest blocker note a person wrote.
function known(config, i, prs) {
  const pr = prs.find((p) => issueFromBranch(config.branchPrefix, p.headRefName) === i.number);
  const note = [...(i.items || [])].reverse().find((c) => BLOCKER_NOTE.test(c.body || "") && !ENGINE_NOTE.test(c.body || ""));
  const first = note ? String(note.body).replace(BLOCKER_NOTE, "").split("\n").map((l) => l.trim()).find(Boolean) : null;
  return [
    `labels ${names(i).join(", ") || "none"}`,
    pr ? `PR #${pr.number}` : "no PR",
    first ? `its blocker note says "${first.slice(0, 200)}"` : "no blocker note",
  ].join("; ");
}

// Run at the end of openStallDecisions, after the fill step (the tick's `stall-decisions` step): a stall or decision
// opened this tick is recorded. Reads only the snapshot and the state directory, so a GitHub rate limit does not stop
// it. One card per issue that is unexplained in two ticks running; a card whose issue is explained, unblocked or closed
// is dismissed. Returns the ids opened.
export function blockedStep(engine, snap, now = engine.now()) {
  if (engine.dryRun || !snap) return [];
  const unblockTo = engine.config?.board?.unblockTo ?? "PendingPick";
  const unexplained = unexplainedBlocked({ config: engine.config, issues: snap.issues || [], prs: snap.prs || [], dir: engine.dir, state: engine.state, store: engine.store ?? null, now, since: Date.parse(snap.at ?? "") });
  const live = new Set(unexplained.map((i) => KEY(i.number)));
  dismissDecisions(engineState(engine), (d) => OWN(d) && !live.has(d.key), "the Blocked issue is no longer unexplained", now);
  const had = new Set(allDecisions(engineState(engine)).filter((d) => OWN(d) && ["open", "answered"].includes(d.status)).map((d) => d.key));
  const seenDoc = engineState(engine).doc("seen");
  const seen = new Set(seenDoc.get({ v: 1, issues: [] }).issues);
  seenDoc.set({ v: 1, issues: unexplained.map((i) => i.number) });
  const opened = [];
  for (const i of unexplained) {
    if (had.has(KEY(i.number)) || !seen.has(i.number)) continue;
    const pr = (snap.prs || []).find((p) => issueFromBranch(engine.config.branchPrefix, p.headRefName) === i.number)?.number ?? null;
    const { decision, created } = requestDecision(engineState(engine), {
      kind: "ask", key: KEY(i.number), target: `issue-${i.number}`, ref: { issue: i.number, pr }, maintainerOnly: true,
      question: `#${i.number} is Blocked, but the engine has no record of why (${known(engine.config, i, snap.prs || [])}).`,
      options: [
        { id: "unblock", label: `Unblock to ${unblockTo}`, effect: `the Blocked label is lifted and #${i.number} goes to ${unblockTo}` },
        { id: "reply", label: "Reply", needsNote: true, effect: `your answer (the note) is posted on the issue, #${i.number} goes to ${unblockTo} and its worker goes on with it` },
        { id: "drop", label: "Drop", effect: `the work is given up: its runs stop, its PR closes and #${i.number} goes back to Triage` },
      ],
      context: { issue: i.number, pr, unexplained: true, priorState: STATES.includes(unblockTo) ? unblockTo : null },
    }, now);
    if (created) opened.push(decision.id);
  }
  return opened;
}
