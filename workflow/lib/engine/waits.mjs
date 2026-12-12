// Waits (docs/workflow.md): an implementer binding that records `wait: { on, issue?, pr?, since, by, why }` gets no turn
// until the wait holds. Each tick checks every wait against the snapshot; a wait that holds is cleared and the bound
// session gets one resume event naming the cause. A maintainer's event clears a wait too (implementers.mjs postEvent).
//
//   main-green    the default branch's newest commit has green checks (snap.main)
//   issue-closed  issue `issue` is closed
//   pr-merged     PR `pr` is merged (a PR closed without merging keeps waiting)
//
// An issue or PR missing from the snapshot is confirmed with one REST read; a failed read leaves the wait for the next tick.
import { readIssue } from "./cleanup.mjs";
import { clearWait, listBindings, postEvent } from "./implementers.mjs";

const short = (sha) => (sha ? String(sha).slice(0, 7) : "?");

// PR `n`'s state from GitHub: { merged } or null (no client, a failed read, or another PR).
async function readPr(engine, n) {
  if (!n || typeof engine.gh?.json !== "function") return null;
  try {
    const got = await engine.gh.json("api", `repos/{owner}/{repo}/pulls/${n}`);
    if (got?.number !== n) return null;
    return { open: got.state === "open", merged: Boolean(got.merged_at) };
  } catch {
    return null;
  }
}

// The cause text when binding `b`'s wait holds, else null.
async function holds(engine, snap, b) {
  const w = b.wait;
  const main = snap.main?.ci === "green" ? `main is green at ${short(snap.main.oid)}.` : "";
  if (w.on === "main-green") return main || null;
  if (w.on === "issue-closed") {
    if (snap.issues.some((i) => i.number === w.issue)) return null;
    return (await readIssue(engine, w.issue))?.state === "closed" ? `#${w.issue} is closed. ${main}`.trim() : null;
  }
  if (w.on === "pr-merged") {
    if (snap.prs.some((p) => p.number === w.pr)) return null;
    return (await readPr(engine, w.pr))?.merged ? `#${w.pr} merged. ${main}`.trim() : null;
  }
  return null;
}

// Resumes every binding whose wait holds. Returns [{ issue, on, text }]. A dry run writes nothing.
export async function waitStep(engine, snap) {
  if (!snap) return [];
  const out = [];
  for (const b of listBindings(engine.dir)) {
    if (!b.wait) continue;
    const text = await holds(engine, snap, b);
    if (!text) continue;
    out.push({ issue: b.issue, on: b.wait.on, text });
    if (engine.dryRun) continue;
    const now = engine.now();
    const wait = b.wait;
    // Clear first: a crash before the event is posted leaves the binding without a wait (no resume lost twice: the key
    // below cannot be added twice), never a wait that holds forever.
    clearWait(engine.dir, b.issue, "engine", now);
    postEvent(engine.dir, b.issue, {
      key: `wait:${b.issue}:${wait.since}`, kind: b.pr ? "revise" : "implement", source: "engine", pr: b.pr ?? null,
      text: `${text} Your wait (${wait.why || wait.on}) is over: continue the work from its current GitHub state.`,
    }, now);
  }
  return out;
}
