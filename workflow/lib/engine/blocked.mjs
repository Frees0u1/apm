// A Blocked issue the engine has no record for: a person set the label, or the record is gone (an old doctor run). It
// gets one maintainer-only `ask` card (kind ask, key blocked:<issue>, context.unexplained) listing what is known, with
// Unblock, Reply and Drop; asks.mjs carries the answer out. `unexplainedBlocked` is also what `apm-flow doctor` lists.
// An open Blocked issue is explained by any of: a Manual label; an open dependency; a valid current blocker note; an open or just answered decision on it or its PR; a
// stall; a run that owns it or whose report is still being delivered; a turn or event waiting in its bound session or a
// queued job; a pause; or a quota cause (ops.mjs restores it).
import { isSignalItem, isTrustedActor, issueDependencies, issueFromBranch, phaseOf, STATES } from "../protocol.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { providerNames } from "../providers.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { engineBlockedNow, quotaBlocked } from "../ops.mjs";
import { allDecisions, dismissDecisions, requestDecision } from "./decisions.mjs";
import { readDrops } from "./drop.mjs";
import { readBinding } from "./implementers.mjs";
import { listRuns, OPEN_STATES, OWNING_STATES } from "./runs.mjs";
import { filesState } from "./state/index.mjs";
import { readStalls } from "./stalls.mjs";
import { filedChildren } from "./publisher.mjs";
import { engineState , stateOf } from "./state/index.mjs";
import { readQueue } from "./store.mjs";
import { requestWork } from "./work.mjs";

// The issues the last tick found unexplained: the snapshot is taken at the start of a tick, so what the engine itself
// changed on GitHub during that tick (an answer's unblock, a drop, a reply that is about to start a run) is not in it.
// A card opens only for an issue still unexplained in the next tick's fresh snapshot.

const KEY = (n) => `blocked:${n}`;
const OWN = (d) => String(d.key ?? "").startsWith("blocked:");
const BLOCKER_NOTE = /<!--\s*apm:blocked\s*-->/;
const ENGINE_NOTE = /<!--\s*apm:engine-blocked\s*-->/;

// The open issues (REST or snapshot shape) that are Blocked with nothing on the engine's side explaining it.
// `since`: when the issues were read. A decision answered, applied or dismissed since then changed the issue after the
// read (an unblock, a drop), so the read is stale for it and it explains the issue.
export function unexplainedBlocked(opts) {
  return blockedFacts(opts).filter((f) => !f.engine && !f.live && !f.waits.deps.length && !f.waits.note).map((f) => f.issue);
}

const section = (body, name) => {
  const m = new RegExp(`\\*\\*${name}\\*\\*[ \\t]*\\r?\\n([\\s\\S]*?)(?=\\n[ \\t]*\\*\\*[A-Za-z][^*\\n]*\\*\\*[ \\t]*(?:\\r?\\n|$)|$)`).exec(body);
  return Boolean(m && m[1].trim());
};

const byTime = (items) => [...items].sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
// The index of the newest non-engine `apm:blocked` comment in a list sorted by time, or -1. `known()` and
// `currentBlockerNote` both use it.
const newestNote = (list) => list.findLastIndex((c) => BLOCKER_NOTE.test(c.body || "") && !ENGINE_NOTE.test(c.body || ""));

// The issue's newest non-engine `apm:blocked` comment, when it still stands: trusted author (a maintainer, or the App
// bot), a non-empty **Reason** and **Needed**, and nothing after it that answers or replaces it (a decision, a resume,
// a later blocker note, a phase marker or a maintainer comment). Comments cut off or unknown: null, the note cannot be shown current.
export function currentBlockerNote(items, complete, config) {
  if (!Array.isArray(items) || complete === false) return null;
  const list = byTime(items);
  const k = newestNote(list);
  if (k < 0) return null;
  const note = list[k];
  if (!isTrustedActor(note.login ?? "", note.bot, config) || !section(note.body, "Reason") || !section(note.body, "Needed")) return null;
  // Answered or replaced: a decision, a resume, a later blocker note, a phase marker (work ran past the block), or a
  // maintainer's own words. Agent text under a maintainer's login (no `identity: app`) is not a person's reply.
  const opts = { maintainers: config.maintainers, agents: providerNames(config) };
  const answered = list.slice(k + 1).some((c) => /<!--\s*apm:(decision|resumed|blocked)\s*-->/.test(c.body || "") || phaseOf(c.body) !== null || (isSignalItem(c, opts) && (c.body || "").trim()));
  return answered ? null : note;
}

// What is about to start or end on work: runs, queued jobs and drops, read once per pass. `workFacts().live(issue, pr)` is
// true for an owning or open run, a turn or event in the bound session, a queued job or a drop to carry out.
export function workFacts({ dir, state = filesState(dir) }) {
  const runs = listRuns(dir);
  const queue = [...readQueue(dir).map((q) => q.job ?? {}), ...readDrops(state)];
  const live = (issue, pr = null) => {
    const mine = (x) => x.issue === issue || (pr != null && x.pr === pr);
    const b = readBinding(state, issue);
    return Boolean(b?.turn || b?.inbox?.length || queue.some((j) => mine({ issue: j.issue ?? null, pr: j.pr ?? null })) || runs.some((r) => mine(r.ref ?? {}) && [...OWNING_STATES, ...OPEN_STATES].includes(r.state)));
  };
  return { runs, queue, live };
}

// Per open Blocked issue (not Manual, not paused): `engine` is true when a stall, a decision or a quota cause explains
// it; `marker` when the engine's own blocker comment is the newest one, or the comments are unknown (ops.mjs
// `engineBlockedNow`); `live` is true when work is about to start or end on it (an owning or open run, a
// turn or event in its bound session, a queued job, a drop to carry out).
export function blockedFacts({ config, issues, prs = [], dir, state = filesState(dir), store = null, now = Date.now(), since = NaN }) {
  const { runs, live: liveOn } = workFacts({ dir, state });
  const stalls = readStalls(state);
  const closedAt = (d) => Math.max(...[d.answer?.at, d.answer?.applied?.at, d.dismissed?.at].map((t) => Date.parse(t ?? "")).filter((t) => t >= 0), -1);
  const decisions = allDecisions(stateOf(dir)).filter((d) => (["open", "answered"].includes(d.status) && !OWN(d)) || closedAt(d) >= since);
  const paused = store ? pausedWork(store) : [];
  const out = [];
  const openNumbers = new Set(issues.map((x) => x.number));
  for (const i of issues) {
    const labels = labelNames(i);
    if (!labels.includes("Blocked") || labels.includes("Manual") || labels.includes("Epic")) continue;
    const pr = prs.find((p) => issueFromBranch(config.branchPrefix, p.headRefName) === i.number)?.number ?? null;
    const mine = (x) => x.issue === i.number || (pr != null && x.pr === pr);
    if (paused.some((p) => p.issue === i.number)) continue;
    // A split parent (task breakdown) is Blocked by the engine while its children are open: nothing to explain.
    if (Object.keys(filedChildren(i.body)).length) continue;
    const b = readBinding(state, i.number);
    const issueRuns = runs.filter((r) => mine(r.ref ?? {}));
    const live = liveOn(i.number, pr);
    const engine = stalls.some(mine) || decisions.some((d) => mine(d.ref ?? {})) || quotaBlocked(issueRuns.filter((r) => r.ref?.issue === i.number), now);
    // A snapshot read back without comments cannot tell the engine's Blocked from a person's: no marker means "engine's".
    const deps = issueDependencies(i, config.dependsPattern).filter((n) => openNumbers.has(n));
    const note = Boolean(currentBlockerNote(i.items, i.complete, config));
    out.push({ issue: i, waits: { deps, note }, engine: Boolean(engine), marker: !i.items || i.complete === false || engineBlockedNow(i.items), live, paused: Boolean(b?.paused) });
  }
  return out;
}

// Run before the work step: a Blocked label a person set on an issue with live work pauses that work through the same
// request `apm-flow work pause` records. A Blocked is a person's when nothing of the engine's explains it, and it must be
// so in two ticks running (the snapshot lags the engine's own label writes). An interrupt of a session is not a pause.
export function handBlockedStep(engine, snap) {
  if (engine.dryRun || !snap) return [];
  const facts = blockedFacts({ config: engine.config, issues: snap.issues || [], prs: snap.prs || [], dir: engine.dir, state: engine.state, store: engine.store ?? null, now: engine.now(), since: Date.parse(snap.at ?? "") });
  const mineNow = facts.filter((f) => !f.engine && !f.marker && !f.paused && f.live).map((f) => f.issue.number);
  const seenDoc = engineState(engine).doc("hand-blocked-seen");
  const seen = new Set(seenDoc.get({ v: 1, issues: [] }).issues);
  seenDoc.set({ v: 1, issues: mineNow });
  const paused = [];
  for (const n of mineNow) {
    if (!seen.has(n)) continue;
    requestWork(engine.dir, { action: "pause", issue: n, by: "engine", reason: "a person set Blocked on it" }, engine.now());
    paused.push(n);
  }
  return paused;
}

// What is known about the issue, in one sentence: its labels, its PR and the newest blocker note a person wrote.
function known(config, i, prs) {
  const pr = prs.find((p) => issueFromBranch(config.branchPrefix, p.headRefName) === i.number);
  const list = byTime(i.items || []);
  const note = list[newestNote(list)];
  const first = note ? String(note.body).replace(BLOCKER_NOTE, "").split("\n").map((l) => l.trim()).find(Boolean) : null;
  return [
    `labels ${labelNames(i).join(", ") || "none"}`,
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
  const unblockTo = engine.config?.board?.unblockTo ?? "Ready";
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
    const target = i.title ? `#${i.number} "${i.title}"` : `#${i.number}`;
    const knownText = known(engine.config, i, snap.prs || []);
    const { decision, created } = requestDecision(engineState(engine), {
      kind: "ask", key: KEY(i.number), target: `issue-${i.number}`, ref: { issue: i.number, pr }, maintainerOnly: true,
      title: i.title ?? null,
      question: `${target} is marked Blocked on GitHub, but APM has no record of why (${knownText}).`,
      questionMsg: { key: "kit.decision.blocked.question", vars: { target, known: knownText } },
      options: [
        {
          id: "unblock", label: `Unblock to ${unblockTo}`, labelMsg: { key: "kit.decision.blocked.unblock.label", vars: { state: unblockTo } },
          effect: `removes Blocked and moves #${i.number} to ${unblockTo}`,
          effectMsg: { key: "kit.decision.blocked.unblock.effect", vars: { issue: i.number, state: unblockTo } },
        },
        {
          id: "reply", label: "Reply", labelMsg: { key: "kit.decision.option.reply.label" }, needsNote: true,
          effect: `posts your note on #${i.number}, moves it to ${unblockTo}, and resumes work`,
          effectMsg: { key: "kit.decision.blocked.reply.effect", vars: { issue: i.number, state: unblockTo } },
        },
        {
          id: "drop", label: "Give up", labelMsg: { key: "kit.decision.option.giveUp.label" },
          effect: `stops any active work, closes its PR, and returns #${i.number} to Triage`,
          effectMsg: { key: "kit.decision.blocked.drop.effect", vars: { issue: i.number } },
        },
      ],
      context: { issue: i.number, pr, unexplained: true, priorState: STATES.includes(unblockTo) ? unblockTo : null },
    }, now);
    if (created) opened.push(decision.id);
  }
  return opened;
}
