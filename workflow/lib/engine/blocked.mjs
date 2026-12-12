// A Blocked issue the engine has no record for: a person set the label, or the record is gone (an old doctor run). It
// gets one maintainer-only `ask` card (kind ask, key blocked:<issue>, context.unexplained) listing what is known, with
// Unblock, Reply and Drop; asks.mjs carries the answer out. `unexplainedBlocked` is also what `apm-flow doctor` lists.
// An open Blocked issue is explained by any of: a Manual label; an open or just answered decision on it or its PR; a
// stall; a run that owns it or whose report is still being delivered; a pause; or a quota cause (ops.mjs restores it).
import { issueFromBranch, STATES } from "../protocol.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { quotaBlocked } from "../ops.mjs";
import { allDecisions, dismissDecisions, requestDecision } from "./decisions.mjs";
import { listRuns, OPEN_STATES, OWNING_STATES } from "./runs.mjs";
import { readStalls } from "./stalls.mjs";

const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));
const KEY = (n) => `blocked:${n}`;
const OWN = (d) => String(d.key ?? "").startsWith("blocked:");
const BLOCKER_NOTE = /<!--\s*apm:blocked\s*-->/;
const ENGINE_NOTE = /<!--\s*apm:engine-blocked\s*-->/;

// The open issues (REST or snapshot shape) that are Blocked with nothing on the engine's side explaining it.
export function unexplainedBlocked({ config, issues, prs = [], dir, store = null, now = Date.now() }) {
  const runs = listRuns(dir);
  const stalls = readStalls(dir);
  const decisions = allDecisions(dir).filter((d) => ["open", "answered"].includes(d.status) && !OWN(d));
  const paused = store ? pausedWork(store) : [];
  return issues.filter((i) => {
    const labels = names(i);
    if (!labels.includes("Blocked") || labels.includes("Manual")) return false;
    const pr = prs.find((p) => issueFromBranch(config.branchPrefix, p.headRefName) === i.number)?.number ?? null;
    const mine = (x) => x.issue === i.number || (pr != null && x.pr === pr);
    if (paused.some((p) => p.issue === i.number)) return false;
    if (stalls.some(mine)) return false;
    if (decisions.some((d) => mine(d.ref ?? {}))) return false;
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

// Run at the end of openStallDecisions, after the fill step (the tick's `stall-decisions` step): a maintainer's reply
// that just woke the issue has its run by then, and a stall or decision opened this tick is recorded. Reads only the
// snapshot and the state directory, so a GitHub rate limit does not stop it. One card per unexplained Blocked issue, and the dismissal of a card whose issue is explained, unblocked
// or closed. Returns the ids opened.
export function blockedStep(engine, snap, now = engine.now()) {
  if (engine.dryRun || !snap) return [];
  const unblockTo = engine.config?.board?.unblockTo ?? "PendingPick";
  const unexplained = unexplainedBlocked({ config: engine.config, issues: snap.issues || [], prs: snap.prs || [], dir: engine.dir, store: engine.store ?? null, now });
  const live = new Set(unexplained.map((i) => KEY(i.number)));
  dismissDecisions(engine.dir, (d) => OWN(d) && !live.has(d.key), "the Blocked issue is no longer unexplained", now);
  const had = new Set(allDecisions(engine.dir).filter((d) => OWN(d) && ["open", "answered"].includes(d.status)).map((d) => d.key));
  const opened = [];
  for (const i of unexplained) {
    if (had.has(KEY(i.number))) continue;
    const { decision, created } = requestDecision(engine.dir, {
      kind: "ask", key: KEY(i.number), target: `issue-${i.number}`, ref: { issue: i.number, pr: null }, maintainerOnly: true,
      question: `#${i.number} is Blocked, but the engine has no record of why (${known(engine.config, i, snap.prs || [])}).`,
      options: [
        { id: "unblock", label: `Unblock to ${unblockTo}`, effect: `the Blocked label is lifted and #${i.number} goes to ${unblockTo}` },
        { id: "reply", label: "Reply", needsNote: true, effect: `your answer (the note) is posted on the issue, #${i.number} goes to ${unblockTo} and its worker goes on with it` },
        { id: "drop", label: "Drop", effect: `the work is given up: its runs stop, its PR closes and #${i.number} goes back to Triage` },
      ],
      context: { issue: i.number, unexplained: true, priorState: STATES.includes(unblockTo) ? unblockTo : null },
    }, now);
    if (created) opened.push(decision.id);
  }
  return opened;
}
