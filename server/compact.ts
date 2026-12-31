// The compact events of the board's live feeds (`compact: true` on `apm.inbox`, `apm.runs` and `apm.runtime`; the For you
// model is cut in server/for-you.ts `compactForYou`). A compact event leaves out what no client reader uses and each empty or
// default field. The schemas in shared/panel.ts give every one of those fields a default, so a compact and a full event
// parse the same way. The server keeps the full read in its cache (the For you model, the sidebar and the status part read
// it); only the pushed event is cut.
import { FINISHED_STATES, needsAttention, type Inbox, type MergeEntry, type MergeQueue, type QueuedJob, type RunRow, type RuntimeEntry } from "../shared/panel.ts";

type Obj = Record<string, unknown>;

// A copy of `o` without the keys whose value is null, undefined or an empty list. `keep` names keys that stay as they are.
function dropEmpty<T extends Obj>(o: T, keep: readonly string[] = []): Partial<T> {
  const out: Obj = {};
  for (const [k, v] of Object.entries(o)) {
    if (!keep.includes(k) && (v === null || v === undefined || (Array.isArray(v) && v.length === 0))) continue;
    out[k] = v;
  }
  return out as Partial<T>;
}

// A merge entry as the shell reads it: the placement (client/format.ts, shared/review-placement.mjs) reads `head`, `stage` and,
// for a hold or a queue entry in stage `held`, `why`; the Agents plates read `needsYou`, `position`, `until` and `outside`.
const HOLD_ONLY = new Set(["held"]);
function compactEntry(e: MergeEntry, hold: boolean): Obj {
  return dropEmpty({
    pr: e.pr, head: e.head, stage: e.stage, needsYou: e.needsYou,
    ...(hold || HOLD_ONLY.has(e.stage) ? { why: e.why } : {}),
    position: e.position, until: e.until, ...(e.outside ? { outside: true } : {}),
  }, ["pr", "head", "stage", "needsYou"]);
}
function compactQueue(q: MergeQueue | null): Obj | null {
  if (!q) return null;
  // An old record may list hold stages in `prs`: they are holds for the placement, so they keep `why` too.
  return { prs: q.prs.map((e) => compactEntry(e, !["merging", "syncing", "next", "backing-off", "held"].includes(e.stage))), ...(q.holds.length ? { holds: q.holds.map((e) => compactEntry(e, true)) } : {}) };
}

// `apm.inbox`: the fields the shell reads (the count of the Needs you chip, the answered overlay, the Agents plates, the
// placement of a PR). The cards themselves come from `apm.for-you`.
export function compactInbox(i: Inbox): Obj {
  return dropEmpty({
    repo: i.repo,
    decisions: i.decisions.map((d) => ({
      id: d.id, ref: d.ref, at: d.at,
      ...(d.key === undefined ? {} : { key: d.key }),
      ...(d.target === undefined ? {} : { target: d.target }),
      ...(d.notifySupervisor === undefined ? {} : { notifySupervisor: d.notifySupervisor }),
    })),
    permissions: i.permissions.map((a) => ({ run: a.run, request: a.request, role: a.role, ref: a.ref, at: a.at })),
    noVerdict: i.noVerdict.map((n) => ({ pr: n.pr })),
    mergeQueue: compactQueue(i.mergeQueue),
    error: i.error,
  });
}

// A run row without its null fields and without the diagnostics that `TaskBrief` reads with `apm.run.get`
// (`delivery.evidence`, `delivery.checked`, `denials`).
export function compactRun(r: RunRow): Obj {
  const { delivery, denials: _denials, times, startedBy, ...rest } = r;
  const d = delivery ? dropEmpty({ source: delivery.source, lastError: delivery.lastError, publishError: delivery.publishError }) : {};
  return dropEmpty({
    ...rest,
    times: Object.fromEntries(Object.entries(times).filter(([, v]) => v !== null)),
    startedBy: startedBy ? dropEmpty(startedBy) : null,
    delivery: Object.keys(d).length ? d : null,
  });
}

// A finished run that holds no slot, needs no attention and is not suspended on the user keeps no row: nothing draws it.
const dropped = (r: RunRow) => FINISHED_STATES.includes(r.state) && !r.slot && !needsAttention(r) && !r.userWaitSuspended;

function compactJob(j: QueuedJob): Obj {
  const { attempt, selfClearing, reasons, handoff, ...rest } = j;
  return {
    ...dropEmpty(rest, ["role"]),
    ...(attempt === 1 ? {} : { attempt }),
    ...(selfClearing ? { selfClearing } : {}),
    ...(reasons.length ? { reasons } : {}),
    ...(Array.isArray(handoff) ? { handoff } : {}),
  };
}

type RunsEvent = { repo: string; runs: RunRow[]; runsTotal: number; runsMore: number; runsCursor: string | null; queued: QueuedJob[]; error: string | null };
export function compactRuns(e: RunsEvent): Obj {
  return dropEmpty({
    repo: e.repo,
    runs: e.runs.filter((r) => !dropped(r)).map(compactRun),
    runsTotal: e.runsTotal || null, runsMore: e.runsMore || null, runsCursor: e.runsCursor,
    queued: e.queued.map(compactJob),
    error: e.error,
  });
}

// A runtime entry without the fields no runtime reader uses, its null fields and its `false` flags. `value` is the value of
// an override, so `false` and null stay there.
const RUNTIME_UNUSED = ["scope", "stall", "autoResumeOnQuota", "quotaArmed", "quotaTargets", "stopped"];
const RUNTIME_FLAGS = ["drain", "noNew", "hard", "expired", "paused", "closing"];
function compactRuntimeEntry(e: RuntimeEntry): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(e)) {
    if (RUNTIME_UNUSED.includes(k) || v === undefined) continue;
    if (k !== "value" && v === null) continue;
    if (RUNTIME_FLAGS.includes(k) && v === false) continue;
    out[k] = v;
  }
  return out;
}
export function compactRuntime(e: { repo: string; entries: RuntimeEntry[]; error: string | null }): Obj {
  return dropEmpty({ repo: e.repo, entries: e.entries.map(compactRuntimeEntry), error: e.error });
}
