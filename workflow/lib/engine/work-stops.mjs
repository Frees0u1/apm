// Work stops (moved from tick.mjs): adopt orphan Working issues, read the dispatch-wide pause, and stop runs whose
// work closed or now carries Manual.
import { ignore } from "../../../shared/ignore.mjs";
import { hasManualLabel, issueFromBranch } from "../protocol.mjs";
import { retireBinding } from "./merge.mjs";
import { targetClosed } from "./post-merge.mjs";
import { handedBack } from "./asks.mjs";
import { ACTIVE_STATES, createRun, hasHandle, listRuns, newRun, ownsTarget, transition, updateRun } from "./runs.mjs";
import { editBinding, listBindings, readBinding } from "./implementers.mjs";
import { engineState } from "./state/index.mjs";
import { isExternal, stopAgent } from "./stop.mjs";
import { GONE_GRACE_MS, openTarget } from "./queue.mjs";

const names = (x) => (x.labels || []).map((l) => (typeof l === "string" ? l : l.name));

// A Working issue on GitHub that no implementer or planner run of the registry covers (a v1 orphan left from before v2
// was installed, or a label set by hand) is adopted as one lost implementer run. It is never retried
// by itself: routing puts it to the supervisor as a decision, because the work may no longer be wanted. Returns the runs.
export function adoptOrphans(engine, snap, runsList) {
  if (!snap) return [];
  const now = engine.now();
  const out = [];
  for (const i of snap.issues.filter((x) => names(x).includes("Working") && !hasManualLabel(x))) {
    if (runsList.some((r) => ["implementer", "planner"].includes(r.role) && r.ref?.issue === i.number) || handedBack(readBinding(engine.state, i.number))) continue;
    const linkedPr = snap.prs.find((p) => p.headRefName === `${engine.config.branchPrefix}${i.number}`) ?? null;
    if (hasManualLabel(linkedPr)) continue;
    const pr = linkedPr?.number ?? null;
    const record = newRun({ repo: engine.repo, issue: i.number, pr, role: "implementer", phase: pr ? "revise" : "implement", startedBy: { kind: "orphan" } }, now);
    record.state = "lost";
    record.note = "Working on GitHub with no run in the registry: no agent works on it";
    record.times.ended = new Date(now).toISOString();
    createRun(engineState(engine), record, now);
    out.push({ run: record.run, issue: i.number, pr });
  }
  return out;
}

// Active dispatch-wide pause entry (no provider), or null.
export function activeDispatchPause(store) {
  if (!store) return null;
  try {
    return store.runtime({ kind: "pause" }).find((e) => !e.provider) ?? null;
  } catch {
    return null;
  }
}

// A live run whose work closed under it (its PR merged or closed, its issue closed) is stopped: it can no longer
// deliver anything, and a verifier on a merged PR or an implementer on a closed issue only spends quota or holds its
// slot/worktree. The snapshot must show it gone for GONE_GRACE_MS (`goneAt` on the run), so a snapshot that lags
// behind a new PR cannot stop a fresh run; unless GitHub itself says closed (targetClosed), which stops it at once. The agent and workspace are archived, and the run becomes `cancelled`.
export async function stopClosedWork(engine, snap, runsList) {
  if (!snap) return [];
  const now = engine.now();
  const at = Date.parse(snap.at) || now;
  const out = [];
  for (const r of runsList.filter((x) => ownsTarget(x) && (x.ref?.issue || x.ref?.pr))) {
    const { gone, checked } = openTarget({ role: r.role, issue: r.ref?.issue ?? null, pr: r.ref?.pr ?? null }, snap, engine.config);
    const verdict = gone ? await targetClosed(engine, checked) : null;
    if (!gone || verdict === false) {
      if (r.goneAt) updateRun(engineState(engine), r.run, { goneAt: null }, now);
      continue;
    }
    if (verdict !== true) {
      if (!r.goneAt) {
        updateRun(engineState(engine), r.run, { goneAt: new Date(at).toISOString() }, now);
        continue;
      }
      if (at - Date.parse(r.goneAt) < GONE_GRACE_MS) continue;
    }
    let note = `stopped by the engine: ${gone}`;
    const backend = engine.backends?.[r.backend?.kind];
    if (backend && hasHandle(r.backend)) {
      try {
        await stopAgent(backend, r.backend, r);
      } catch (e) {
        note += ` (archiving its agent failed: ${String(e?.message || e).split("\n")[0]})`;
      }
      if (r.backend?.workspaceId && !isExternal(r.backend) && typeof backend.archiveWorkspace === "function") {
        const shared = listRuns(engineState(engine)).some((x) => ownsTarget(x) && x.run !== r.run && x.backend?.workspaceId === r.backend.workspaceId);
        if (!shared) {
          try {
            await backend.archiveWorkspace(r.backend.workspaceId);
          } catch (e) {
            ignore("a workspace that cannot be archived only stays listed", e);
          }
        }
      }
    }
    transition(engineState(engine), r.run, "cancelled", { note, routed: { at: new Date(now).toISOString(), next: "none", by: "engine" } }, now);
    engineState(engine).events.append({ kind: "run.cancel", run: r.run, by: "engine", reason: gone }, now);
    out.push({ run: r.run, role: r.role, ref: r.ref, gone });
  }
  // A bound implementer stays (standby) until its issue closes (the engine's own merge retires it at once, merge.mjs),
  // or, after a split, until the tracker has no open PR: then, after the same grace, the issue's agents and workspace
  // are archived and the binding removed.
  const prefix = engine.config?.branchPrefix || "";
  for (const b of listBindings(engine.state)) {
    if (listRuns(engine.dir).some((r) => ownsTarget(r) && r.role === "implementer" && r.ref?.issue === b.issue)) continue;
    const openPr = snap.prs.some((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue));
    const target = openTarget({ role: "implementer", issue: b.issue }, snap, engine.config);
    const gone = target.gone ?? (b.split && !b.turn && !b.inbox.length && !openPr ? `#${b.issue} was split into child issues` : null);
    const verdict = target.gone ? await targetClosed(engine, target.checked) : null;
    if (!gone || verdict === false) {
      if (b.goneAt) editBinding(engine.state, b.issue, (x) => ({ ...x, goneAt: null }), now);
      continue;
    }
    if (verdict !== true) {
      if (!b.goneAt) {
        editBinding(engine.state, b.issue, (x) => ({ ...x, goneAt: new Date(at).toISOString() }), now);
        continue;
      }
      if (at - Date.parse(b.goneAt) < GONE_GRACE_MS) continue;
    }
    const { archived, retired } = await retireBinding(engine, b.issue, b.pr, gone);
    if (!retired) continue;
    out.push({ runs: archived, role: "implementer", ref: { issue: b.issue, pr: b.pr }, gone, archived: true });
  }
  return out;
}

// A live non-forced run whose issue or PR now carries Manual is cancelled so it does not race with maintainer edits.
export async function stopManualWork(engine, snap, runsList) {
  if (!snap) return [];
  const now = engine.now();
  const out = [];
  const prefix = engine.config?.branchPrefix || "";
  for (const r of runsList.filter((x) => ACTIVE_STATES.includes(x.state) && !x.startedBy?.force && (x.ref?.issue || x.ref?.pr))) {
    const pr = r.ref?.pr ? (snap.prs || []).find((p) => p.number === r.ref.pr) ?? null : null;
    const issueNum = r.ref?.issue ?? (pr && prefix ? issueFromBranch(prefix, pr.headRefName) : null);
    const issue = issueNum ? (snap.issues || []).find((i) => i.number === issueNum) ?? null : null;
    const linkedPr = !pr && issueNum && prefix ? (snap.prs || []).find((p) => issueFromBranch(prefix, p.headRefName) === issueNum) ?? null : null;
    if (!hasManualLabel(issue) && !hasManualLabel(pr) && !hasManualLabel(linkedPr)) continue;
    const reason = "Manual label added";
    let note = `stopped by the engine: ${reason}`;
    const backend = engine.backends?.[r.backend?.kind];
    if (backend && hasHandle(r.backend)) {
      try {
        await stopAgent(backend, r.backend, r);
      } catch (e) {
        note += ` (archiving its agent failed: ${String(e?.message || e).split("\n")[0]})`;
      }
    }
    transition(engineState(engine), r.run, "cancelled", { note, routed: { at: new Date(now).toISOString(), next: "none", by: "engine" } }, now);
    engineState(engine).events.append({ kind: "run.cancel", run: r.run, by: "engine", reason }, now);
    out.push({ run: r.run, role: r.role, ref: r.ref, reason });
  }
  return out;
}
