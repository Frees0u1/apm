// Giving up work (the maintainer's `drop` answer to a stalled decision, stalled.mjs). The answer is recorded at once
// (drops.json) and carried out by the tick's drop step, which needs the backend and GitHub: every live run on the issue
// or PR is cancelled and its agent archived, the issue's implementer binding is retired, an open PR is closed with a
// comment (its branch is kept, so the work can be read or reopened later), and an open issue goes back to Triage with a
// comment saying who gave it up and why. A step that fails stays pending and is tried again next tick.
import { engineState, stateOf } from "./state/index.mjs";
import path from "node:path";
import { issueFromBranch, marker, STATES } from "../protocol.mjs";
import { cancelRun } from "./control.mjs";
import { mergerOf, retireBinding } from "./merge.mjs";
import { listRuns, ownsTarget } from "./runs.mjs";
import { clearStall, readStalls } from "./stalls.mjs";
import { locked, readJson, writeJson } from "./store.mjs";

export const DROPS = "drops.json";
const MUTEX = "drops.lock";
const fileOf = (dir) => path.join(dir, DROPS);

export const readDrops = (dir) => readJson(fileOf(dir), { v: 1, drops: [] }).drops ?? [];
const edit = (dir, fn) => locked(dir, MUTEX, () => {
  const drops = fn(readDrops(dir));
  writeJson(fileOf(dir), { v: 1, drops });
  return drops;
});

// Records a drop { issue, pr, by, decision, reason } to carry out. One per target.
export function requestDrop(dir, drop, now = Date.now()) {
  const same = (x) => (x.issue ?? null) === (drop.issue ?? null) && (x.pr ?? null) === (drop.pr ?? null);
  edit(dir, (all) => [...all.filter((x) => !same(x)), { ...drop, issue: drop.issue ?? null, pr: drop.pr ?? null, at: new Date(now).toISOString(), error: null }]);
  stateOf(dir).events.append({ kind: "drop.request", issue: drop.issue ?? null, pr: drop.pr ?? null, by: drop.by, decision: drop.decision ?? null }, now);
}

const why = (d) => `${d.by} gave this up${d.decision ? ` (APM decision ${d.decision})` : ""}${d.reason ? `: ${d.reason}` : ""}.`;

// Carries out the pending drops. Returns [{ issue, pr, done, error? }].
export async function dropStep(engine, snap) {
  if (engine.dryRun) return [];
  const out = [];
  for (const pending of readDrops(engine.dir)) {
    const now = engine.now();
    // An issue's open PR, when the decision did not name one: the PR on the issue's branch.
    const d = { ...pending, pr: pending.pr ?? (pending.issue && snap?.prs.find((p) => engine.config?.branchPrefix && issueFromBranch(engine.config.branchPrefix, p.headRefName ?? "") === pending.issue)?.number) ?? null };
    try {
      for (const r of listRuns(engineState(engine)).filter((x) => ownsTarget(x) && ((d.issue && x.ref?.issue === d.issue) || (d.pr && x.ref?.pr === d.pr)))) {
        await cancelRun(engine, r.run, { by: d.by, backend: engine.backends?.[r.backend?.kind] ?? null, note: `given up by ${d.by}` });
      }
      if (d.issue) await retireBinding(engine, d.issue, d.pr, `given up by ${d.by}`);
      const prOpen = d.pr && (snap ? snap.prs.some((p) => p.number === d.pr) : true);
      const issueOpen = d.issue && (snap ? snap.issues.some((i) => i.number === d.issue) : true);
      if (prOpen || issueOpen) {
        const gh = await mergerOf(engine);
        if (prOpen) {
          gh.comment(d.pr, `${marker("dropped")}\n${why(d)} The PR is closed; its branch is kept.`);
          gh.gh("pr", "close", String(d.pr));
        }
        if (issueOpen) {
          gh.setState(d.issue, STATES, "Triage"); // lifecycle: drop
          gh.comment(d.issue, `${marker("dropped")}\n${why(d)} The issue is back in Triage${d.pr ? `; PR #${d.pr} is closed and its branch kept` : ""}. Move it to PendingPick to start over.`);
        }
      }
      for (const s of readStalls(engine.dir).filter((x) => (d.issue && x.issue === d.issue) || (d.pr && x.pr === d.pr))) clearStall(engine.dir, s.key, now, `given up by ${d.by}`);
      edit(engine.dir, (all) => all.filter((x) => !(x.issue === pending.issue && x.pr === pending.pr)));
      engineState(engine).events.append({ kind: "drop", issue: d.issue, pr: d.pr, by: d.by, decision: d.decision ?? null }, now);
      out.push({ issue: d.issue, pr: d.pr, done: true });
    } catch (e) {
      const error = String(e?.message || e).split("\n")[0];
      edit(engine.dir, (all) => all.map((x) => (x.issue === pending.issue && x.pr === pending.pr ? { ...x, error } : x)));
      out.push({ issue: d.issue, pr: d.pr, done: false, error });
    }
  }
  return out;
}
