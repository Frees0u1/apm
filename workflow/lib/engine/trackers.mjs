// The trackers of a merged or closed child (spec: workflow/spec/merge.md section 3; engine.md, the trackers step).
import { engineState } from "./state/index.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { hasManualLabel, isEpic, marker, STATES } from "../protocol.mjs";
import { filedChildren } from "./publisher.mjs";
import { allDecisions, requestDecision } from "./decisions.mjs";


// The tracker a merged child belongs to (its `Part of #<parent>` line), closed once every child the engine filed in
// its `## Children` list is closed: the boxes ticked, a comment, the state cleared. GitHub does not close a parent
// when its sub-issues close, and admission never starts a tracker, so nothing else would finish it.
//
// The close cascades: a tracker that closes may itself be a child of a tracker (`Part of` its own body), which is
// checked the same way, up to TRACKER_DEPTH levels. The checklist ticks every closed child, not only the merged one.
// Two levels: an epic (label Epic), its split item (a tracker), and the PR-sized child of that item.
export const TRACKER_DEPTH = 2;
const issueRead = (gh, n) => gh.json("api", `repos/{owner}/{repo}/issues/${n}`);
const partOf = (body) => Number(/^Part of #(\d+)\.?\s*$/m.exec(body || "")?.[1]) || null;

// Whether an issue is an item of an epic: one of its `Part of #<parent>` trackers, within TRACKER_DEPTH levels, carries
// the Epic label. `issue` is the issue read (REST shape). Reads each parent once; a failed read ends the walk.
export function epicOf(gh, issue) {
  const seen = new Set([issue?.number]);
  let body = issue?.body;
  for (let depth = 0; depth < TRACKER_DEPTH; depth++) {
    const parent = partOf(body);
    if (!parent || seen.has(parent)) return false;
    seen.add(parent);
    const p = issueRead(gh, parent);
    if (isEpic(p)) return true;
    body = p?.body;
  }
  return false;
}

// The open issues that break the two-level shape, as text lines for `apm-flow doctor`: an epic whose `apm:child` list
// names an epic (nested epics), and a tracker whose own parent is already a child of another tracker (a third level).
export function trackerProblems(issues) {
  const byNumber = new Map((issues || []).map((i) => [i.number, i]));
  const out = [];
  for (const i of issues || []) {
    const kids = Object.values(filedChildren(i.body));
    if (!kids.length) continue;
    if (isEpic(i)) {
      for (const n of kids) if (isEpic(byNumber.get(n))) out.push(`#${i.number}: epic lists epic #${n} as an item (nested epics)`);
    }
    const parent = byNumber.get(partOf(i.body));
    // A level counts only when the cascade reaches it: the grandparent is open and lists the parent as an engine-filed child.
    const grand = parent && byNumber.get(partOf(parent.body));
    if (grand && Object.values(filedChildren(grand.body)).includes(parent.number)) out.push(`#${i.number}: tracker is a third level (under #${parent.number}, under #${grand.number})`);
  }
  return out;
}

// Whether an issue body has an exit-criteria section: a level-2 or level-3 heading "Exit criteria" (any case, an
// optional trailing colon) with at least one non-empty line before the next heading (spec: states.md, Epics).
export function hasExitCriteria(body) {
  const lines = String(body ?? "").split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/^#{2,3}[ \t]+exit criteria[ \t]*:?[ \t]*#*[ \t]*$/i.test(lines[i].trim())) continue;
    for (const line of lines.slice(i + 1)) {
      if (/^#{1,6}\s/.test(line)) break;
      if (line.trim()) return true;
    }
  }
  return false;
}

const holdsForExit = (p) => isEpic(p) && hasExitCriteria(p.body);
export const EPIC_EXIT_ANSWERED = marker("epic-exit-answered");

// Whether a child reads closed; a child that cannot be read (deleted, no access) counts as not closed.
export const readableIsClosed = (gh) => (n) => {
  try {
    return issueRead(gh, n)?.state === "closed";
  } catch (e) {
    ignore("a child that cannot be read is not closed", e);
    return false;
  }
};
const epicExitKey = (n) => `epic-exit:${n}`;

// One tracker: ticks the box of every child that is closed (`isClosed(n)`; `known` is a child known closed) and, when
// every filed child is closed, comments, closes it and clears its state. Returns { closed, ticked, held? }. A tracker
// that is not open, lists no engine-filed child, or does not list `known` is left alone. An epic with an exit-criteria
// section is not closed (`held: "exit-criteria"`): a maintainer checks the criteria first. `force` skips that hold.
export function finishTracker(gh, parent, { known = null, isClosed = (n) => issueRead(gh, n)?.state === "closed", p = null, force = false } = {}) {
  // (the default read throws for a deleted child: the merge path's step catches it, the sweep passes its own isClosed)
  p ??= issueRead(gh, parent);
  const kids = Object.values(filedChildren(p?.body));
  if (p?.state !== "open" || !kids.length || (known != null && !kids.includes(known))) return { closed: false, ticked: false };
  const closed = new Set(kids.filter((n) => n === known || isClosed(n)));
  const body = p.body.replace(/^(\s*[-*] )\[ \]( #(\d+)\b.*<!-- apm:child \S+ -->)/gm, (m, a, b, n) => (closed.has(Number(n)) ? `${a}[x]${b}` : m));
  const ticked = body !== p.body;
  if (ticked) gh.json("api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${parent}`, "-f", `body=${body}`);
  if (closed.size < kids.length) return { closed: false, ticked };
  if (!force && holdsForExit(p)) return { closed: false, ticked, held: "exit-criteria" };
  gh.comment(parent, `${marker("done")}\nEvery child issue is closed (${kids.map((n) => `#${n}`).join(", ")}): the APM engine closes this tracker.`);
  gh.gh("issue", "close", String(parent));
  gh.setState(parent, STATES, null); // lifecycle: tracker-close
  return { closed: true, ticked };
}

// Walks up from a closed issue: its tracker, that tracker's tracker, and so on, while each one closes. Stops at the
// first tracker that stays open, at TRACKER_DEPTH, or on a `Part of` cycle. Returns the trackers it closed, in order.
export function closeFinishedTracker(gh, issue, opts = {}) {
  const out = [];
  const seen = new Set([issue]);
  let current = issue;
  let body = opts.body ?? null;
  for (let depth = 0; depth < TRACKER_DEPTH; depth++) {
    const parent = partOf(body ?? issueRead(gh, current)?.body);
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    const p = issueRead(gh, parent);
    if (hasManualLabel(p) || !finishTracker(gh, parent, { known: current, isClosed: opts.isClosed, p }).closed) break;
    out.push(parent);
    current = parent;
    body = p.body;
  }
  return out;
}

const exitCardExists = (engine, n) => allDecisions(engineState(engine)).some((d) => d.key === epicExitKey(n));

const hasUnticked = (body) => /^\s*[-*] \[ \] #\d+\b.*<!-- apm:child \S+ -->/m.test(String(body));
// A held epic whose items are all gone, whose boxes are all ticked and whose card exists: the sweep reads nothing for it.
const heldAndSettled = (engine, t, allGone) => allGone && holdsForExit(t) && !hasUnticked(t.body) && exitCardExists(engine, t.number);

// A held epic (all items closed, exit criteria in its body): one comment and one maintainer card, each safe to repeat.
// A card in any status counts, so a "keep open" answer does not open a new card on every tick; the comment is found on
// GitHub by its marker, so a new engine state does not post it twice.
function epicExitCheck(engine, t, kids) {
  const gh = engine.gh;
  const n = t.number;
  if (exitCardExists(engine, n)) return;
  const items = gh.issueItems(n);
  // A "keep open" answer leaves a marker on GitHub: the state prune can delete the answered card, but not the marker.
  if (items.some((c) => (c.body || "").includes(EPIC_EXIT_ANSWERED))) return;
  const list = kids.map((k) => `#${k}`).join(", ");
  if (!items.some((c) => (c.body || "").includes(marker("epic-exit")))) {
    gh.comment(n, `${marker("epic-exit")}\nEvery item of this epic is closed (${list}). The epic stays open: its body has exit criteria that a maintainer must check. The engine opened a decision card for the maintainer to close the epic or keep it open.`);
  }
  const { created } = requestDecision(engineState(engine), {
    kind: "ask", key: epicExitKey(n), target: `issue-${n}`, ref: { issue: n, pr: null }, maintainerOnly: true,
    context: { epicExit: true, issue: n },
    question: `Every item of epic #${n} is closed (${list}). The epic has exit criteria that need a check. Close the epic, or keep it open?`,
    questionMsg: { key: "kit.decision.epicExit.question", vars: { issue: n, items: list } },
    options: [
      {
        id: "close-epic", label: "Close the epic", labelMsg: { key: "kit.decision.epicExit.close.label" },
        effect: `closes #${n} as completed and clears its state labels`,
        effectMsg: { key: "kit.decision.epicExit.close.effect", vars: { issue: n } },
      },
      {
        id: "keep", label: "Keep it open", labelMsg: { key: "kit.decision.epicExit.keep.label" },
        effect: `changes nothing: #${n} stays open until you record evidence or file follow-up work and close it`,
        effectMsg: { key: "kit.decision.epicExit.keep.effect", vars: { issue: n } },
      },
    ],
  }, engine.now());
  if (created) engineState(engine).events.append({ kind: "tracker.exit-check", issue: n }, engine.now());
}

// The tick's tracker sweep: an open tracker (engine-filed `apm:child` lines, not Manual) with a child that is no longer
// open gets its boxes ticked, and is closed when every child is closed, whatever closed them (by hand, not planned, a
// child tracker the engine closed); the close then cascades up. The snapshot lists every open issue, so a child
// missing from it is only a candidate: a live read confirms it, and only for a tracker with an unticked candidate
// (a tracker already ticked reads nothing). Returns the trackers closed. A dry run does nothing.
export function trackerSweep(engine, snap) {
  const gh = engine.gh;
  if (!snap || !gh || engine.dryRun) return [];
  const open = new Set((snap.issues || []).map((i) => i.number));
  const live = new Map();
  // A trackers this sweep closed counts closed at once (the snapshot still lists it); a child that cannot be read
  // (deleted, no access) is not closed, so it never stops the other children's boxes from being ticked.
  const isClosed = (n) => {
    if (live.has(n)) return live.get(n);
    if (open.has(n)) return false;
    let closed = false;
    try {
      closed = issueRead(gh, n)?.state === "closed";
    } catch (e) {
      ignore("a child that cannot be read is not closed", e);
    }
    live.set(n, closed);
    return closed;
  };
  const out = [];
  for (const t of snap.issues || []) {
    if (hasManualLabel(t) || !open.has(t.number) || live.get(t.number)) continue;
    const kids = Object.values(filedChildren(t.body));
    const gone = kids.filter((n) => !open.has(n));
    if (!gone.length) continue;
    // A held epic whose card exists and whose boxes are all ticked has nothing left to read or post.
    if (heldAndSettled(engine, t, gone.length === kids.length)) continue;
    // Something to do: a box to tick, or every child is gone so the tracker can close (a close that failed halfway, or
    // boxes ticked by hand, is retried here).
    const unticked = new Set([...String(t.body).matchAll(/^\s*[-*] \[ \] #(\d+)\b.*<!-- apm:child \S+ -->/gm)].map((m) => Number(m[1])));
    if (gone.length < kids.length && !gone.some((n) => unticked.has(n))) continue;
    try {
      // The children are confirmed before the tracker is read: one that never reads closed costs no tracker read.
      if (!gone.some(isClosed)) continue;
      const res = finishTracker(gh, t.number, { isClosed });
      if (res.held) epicExitCheck(engine, t, kids);
      if (!res.closed) continue;
      for (const n of [t.number, ...closeFinishedTracker(gh, t.number, { body: t.body, isClosed })]) {
        live.set(n, true);
        out.push(n);
        engineState(engine).events.append({ kind: "tracker.closed", issue: n }, engine.now());
      }
    } catch (e) {
      ignore("a tracker that cannot be finished is tried again by the next tick", e);
    }
  }
  return out;
}
