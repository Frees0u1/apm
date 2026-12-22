// The merge queue record (merge-queue.json, spec: workflow/spec/merge.md): where each open PR stands and why it has not
// merged. Split from merge.mjs, which holds the merge itself; this module reads from it and is never imported by it.
import { isMaintainer } from "../protocol.mjs";
import { verdictInfoFor } from "../verdict.mjs";
import { verifierMismatchStallKey } from "./delivery.mjs";
import { readStalls } from "./stalls.mjs";
import { runtimeGates } from "./admit.mjs";
import { readBinding, refusalText } from "./implementers.mjs";
import { duplicateOf, manualWaiver, prLink } from "./link.mjs";
import { reviewGate } from "./reviews.mjs";
import { CHECKS_GRACE_MS, ciState, LOCAL_DAY_MS } from "./snapshot.mjs";
import { approvedViaOf } from "./approvals.mjs";
import { askOpenOf,askSettledOf, openDecisions } from "./decisions.mjs";
import { engineState } from "./state/index.mjs";
import { verifierRefusalText } from "./store.mjs";
import { verifierOverrideOf } from "./verifier-loop.mjs";
import { approvalOf, implementerHoldOf, issueNumberOf, MERGE_ATTEMPTS, mergeGate, readMerge, readMerges, runningVerifier, syncOf, WAIVED_VERDICT } from "./merge.mjs";

const names = (x) => (x?.labels || []).map((l) => (typeof l === "string" ? l : l.name));
const short = (sha) => String(sha ?? "").slice(0, 12);
const firstLine = (e) => String(e?.message || e).split("\n")[0];

// Why a PR is not merged, by a stable code: what clears the hold, and whether only the maintainer can clear it. The
// codes come from mergeGate (its `code`) and from the merge step (the rest). Documented in workflow/spec/merge.md.
const CONFLICT_KEEPS = ["no-head", "draft", "fork", "base", "blocked", "working", "verifier-needs-user"];
export const HOLDS = {
  "no-head": { clears: "a head commit on the PR", needsYou: false },
  draft: { clears: "the maintainer marks the PR ready for review", needsYou: false },
  fork: { clears: "nothing: a fork's PR is merged by hand", needsYou: false },
  base: { clears: "the PR targets the default branch", needsYou: false },
  blocked: { clears: "the maintainer answers the blocker", needsYou: true },
  working: { clears: "the implementer hands over", needsYou: false },
  conflicting: { clears: "the implementer merges the default branch in and pushes", needsYou: false },
  "no-approval": { clears: "a maintainer approves this head", needsYou: false },
  reviewers: { clears: "the reviewers report and the implementer addresses their findings", needsYou: false },
  "no-verdict": { clears: "the verifier is started and reports on this head", needsYou: false },
  "later-words": { clears: "the implementer answers the maintainer's words", needsYou: false },
  "verifier-fail": { clears: "the implementer pushes a fix", needsYou: false },
  "verifier-mismatch": { clears: "the verifier mismatch stall is resolved and the current head is verified", needsYou: true },
  "verifier-needs-user": { clears: "the maintainer answers the verifier", needsYou: true },
  "checks-red": { clears: "the implementer fixes the checks", needsYou: false },
  "checks-pending": { clears: "the checks finish", needsYou: false },
  "no-checks": { clears: "the checks register (or the grace period ends)", needsYou: false },
  "runtime-hold": { clears: "the maintainer lifts the hold", needsYou: false },
  paused: { clears: "dispatch resumes", needsYou: false },
  "implementer-turn": { clears: "the implementer's turn ends", needsYou: false },
  "implementer-inbox": { clears: "the implementer handles its waiting events", needsYou: false },
  "implementer-needs-user": { clears: "the maintainer answers the implementer's question", needsYou: true },
  "implementer-waiting": { clears: "the implementer's wait condition is met or lifted", needsYou: false },
  "implementer-paused": { clears: "the maintainer resumes the implementer", needsYou: true },
  "verifier-running": { clears: "the verifier reports", needsYou: false },
  backoff: { clears: "the back-off ends and the merge is tried again", needsYou: false },
  refused: { clears: "the branch is updated and the new head approved", needsYou: false },
  "freshness-unknown": { clears: "GitHub answers the compare of the head with the default branch", needsYou: false },
  syncing: { clears: "GitHub merges the default branch into the branch and the checks pass on the new head", needsYou: false },
};
// The same two holds for a PR outside APM, where no implementer syncs or fixes the branch.
const OUTSIDE_HOLDS = {
  conflicting: { why: () => "conflicts with the default branch: outside APM, so nobody syncs it", clears: "you merge the default branch in and push, or close the PR" },
  "checks-red": { why: (pr) => `checks failed on head ${short(pr.headRefOid)}: outside APM, so nobody fixes them`, clears: "you fix the failing checks and push, or close the PR" },
};
// The PRs merged in the last 15 minutes (the `merged` events), for the queue's tail.
export const RECENT_MERGES_MS = 15 * 60_000;

// The newest maintainer approval on the head, else on an older commit that no later maintainer change request on that
// commit takes back: { by, sha, at } or null. The record shows the stale one beside the head.
export function latestApproval(pr, config) {
  const current = approvalOf(pr, config);
  if (current) return current;
  const maintainers = config?.maintainers ?? [];
  const mine = (pr?.reviewItems || []).filter((r) => (r.approved || r.changes) && isMaintainer(r.login, maintainers));
  const byAt = (a, b) => String(a.at).localeCompare(String(b.at));
  const open = [];
  for (const commit of new Set(mine.map((r) => r.commit))) {
    const last = mine.filter((r) => r.commit === commit).sort(byAt).at(-1);
    if (last.approved) open.push(last);
  }
  const a = open.sort(byAt).at(-1);
  return a ? { by: a.login, sha: a.commit, at: a.at } : null;
}
// The conflict hold of a PR whose gate code is `gateCode`, or null. GitHub runs no CI on a conflicting PR, so the gate's
// no-checks would mislead: the engine sends the implementer a sync-main (snapshot-events.mjs conflictEvents). A hold the
// maintainer must clear, and a stalled implementer, keep their own entry.
function conflictHold(engine, pr, gateCode) {
  const n = issueNumberOf(pr, engine.config);
  if (pr.mergeable !== "CONFLICTING" || CONFLICT_KEEPS.includes(gateCode)) return null;
  const b = n ? readBinding(engine.state, n) : null;
  if (b?.stall) return null;
  const unsent = refusalText(b) && (b.inbox || []).some((e) => e.kind === "sync-main" && e.head === pr.headRefOid);
  if (unsent) return { code: "conflicting", why: `conflicting: sync-main waiting; ${refusalText(b)}` };
  const sent = [...(b?.inbox || []), ...(b?.turn?.events || [])].some((e) => e.kind === "sync-main" && e.head === pr.headRefOid)
    || (b?.seen || []).some((k) => k.startsWith(`sync-main:conflict:${pr.headRefOid}:`) || k === `sync-main:${pr.headRefOid}`);
  return { code: "conflicting", why: sent ? "conflicting: sync-main sent" : "conflicting" };
}

// Why a PR has no verdict on its head: a verifier job that waits in the queue says why admit refused it.
const noVerdictWhy = (engine, pr) => verifierRefusalText(engine.dir, pr.number) ?? `no verifier verdict on head ${short(pr.headRefOid)} yet`;

// For a PR with no maintainer approval of its head: the first other hold, { code, why }, in the order a merge would meet
// them, or null when the approval is the only thing missing. Reads only the engine's own files and the snapshot.
function unapprovedHold(engine, pr, { gate, items, now, askSettled = null, askOpen = null }) {
  const n = issueNumberOf(pr, engine.config);
  // The verifier's question to the maintainer comes first: nothing else clears it, and it must stay in "Your review".
  // Once the card is settled the maintainer has answered: the verifier runs again, and the PR waits for it.
  const info = verdictInfoFor(items, pr.headRefOid, engine.config);
  const verdict = info?.status ?? null;
  if (verdict === "needs-user" && askSettled?.(info.run)) return { code: "verifier-running", why: "the verifier asked the maintainer and runs again on the answer" };
  if (verdict === "needs-user" || (!info && askOpen?.(pr.number, pr.headRefOid))) return { code: "verifier-needs-user", why: "the verifier asked the maintainer" };
  const implementer = implementerHoldOf(engine, pr);
  if (implementer) return implementer;
  const reviewers = reviewGate(engine.state, pr.number, n);
  if (reviewers) return { code: "reviewers", why: reviewers };
  if (verdict === "fail") return { code: "verifier-fail", why: `the verifier failed head ${short(pr.headRefOid)}` };
  const verifier = verdict ? null : runningVerifier(engine, pr);
  if (verifier) return { code: "verifier-running", why: `the verifier is still checking head ${short(pr.headRefOid)}` };
  const mismatch = !verdict && engine.state ? readStalls(engine.state).find((s) => s.key === verifierMismatchStallKey(pr.number)) : null;
  if (mismatch) return { code: "verifier-mismatch", why: mismatch.reason };
  const conflict = conflictHold(engine, pr, gate.code);
  if (conflict) return conflict;
  const ci = ciState(pr);
  if (ci === "red") return { code: "checks-red", why: `checks failed on head ${short(pr.headRefOid)}` };
  if (ci === "pending") return { code: "checks-pending", why: "checks pending" };
  if (ci === "none" && !(now - Date.parse(pr.headSeenAt ?? "") >= CHECKS_GRACE_MS)) return { code: "no-checks", why: `no checks yet on head ${short(pr.headRefOid)}` };
  if (!verdict) return { code: "no-verdict", why: noVerdictWhy(engine, pr) };
  return null;
}

// The merge queue record (merge-queue.json, spec: workflow/spec/merge.md): for every open, non-draft, non-Manual PR that
// is in PendingReview or has a maintainer approval, where it stands and why it has not merged. Built from the snapshot
// and the engine's own files; it calls nothing on GitHub (items: the comment lists mergeStep already read for partial PRs).
// outcomes: this tick's merge outcomes; paused: why nothing merges now (a reason string) or null.
export function mergeQueue(engine, snap, { outcomes = [], items = new Map(), paused = null, now = engine.now() } = {}) {
  const config = engine.config;
  const gates = runtimeGates(engine.store ?? null);
  const pause = paused ?? gates.paused.all ?? null;
  const held = new Set(gates.held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  const records = readMerges(engine.state);
  const askSettled = askSettledOf(engine.state);
  const askOpen = askOpenOf(engine.state);
  const dups = duplicateOf(snap, config);
  const supervisorEvents = engine.state ? engine.state.events.read({ kind: "supervisor.approve" }) : [];
  const entries = [];
  const holds = [];
  const prevQueue = engine.state ? readMergeQueue(engine.state) : null;
  for (const pr of snap?.prs || []) {
    if (pr.isDraft) continue;
    const n = issueNumberOf(pr, config);
    const issue = n ? (snap.issues || []).find((i) => i.number === n) ?? null : null;
    const outside = !n;
    const link = outside ? prLink(pr, snap, config) : null;
    const linkedBy = link?.via === "closes" ? "closes" : null;
    const manual = outside && manualWaiver(pr, snap);
    const rec = records[String(pr.number)];
    const sync = syncOf(rec, pr);
    // A head that appeared after the sync request, before the merge step confirmed it as GitHub's own: still the sync, so
    // it keeps its place and the approval it carries instead of looking like a foreign push.
    const unconfirmed = rec?.awaiting && rec.from && rec.approval && pr.headRefOid !== rec.from ? rec : null;
    const carried = sync ?? unconfirmed;
    // The maintainer's Approve anyway on this head is its approval, as in mergeGate.
    const override = verifierOverrideOf(engine.state, pr.number, pr.headRefOid);
    const latest = latestApproval(pr, config);
    const carriedApproval = carried && !approvalOf(pr, config);
    const overrideApproval = !carriedApproval && override && latest?.sha !== pr.headRefOid;
    const approval = carriedApproval ? { ...carried.approval, sha: pr.headRefOid } : overrideApproval ? { by: override.by, sha: pr.headRefOid, at: override.at } : latest;
    // Display only: the carried approval keeps the head it was given on, so a sync does not turn it into a maintainer's.
    const approvedVia = overrideApproval ? "maintainer" : approvedViaOf(supervisorEvents, pr, carriedApproval ? carried.approval : latest);
    const closed = linkedBy ? (snap.issues || []).find((i) => i.number === link.issue) : null;
    if (!approval && !names(pr).includes("PendingReview") && !names(issue).includes("PendingReview") && !names(closed).includes("PendingReview")) continue;
    const gate = mergeGate(pr, { config, snap, items: items.get(pr.number) ?? pr.comments ?? [], now, sync, override, askSettled, askOpen });
    const partial = pr.complete === false && !items.has(pr.number);
    const onHead = rec?.head === pr.headRefOid ? rec : null;
    const approvedHead = approval ? approval.sha : null;
    const done = outcomes.find((o) => o.pr === pr.number && ["merged", "checking"].includes(o.state));
    let code = null;
    let why = null;
    let stage;
    let conflict;
    let attempts = null;
    let until = null;
    let step = null;
    if (done || ["merging", "merged"].includes(onHead?.state)) {
      stage = "merging";
      why = "the merge is under way";
      step = { n: 3, of: MERGE_STEPS, doing: "merging" };
    } else if (onHead?.state === "refused") {
      stage = "refused";
      code = "refused";
      why = firstLine(onHead.error ?? "GitHub refused the merge");
      if (outside) {
        // Nobody is bound to this branch: say what happened and who acts instead of a bare "needs you".
        const conflicts = pr.mergeable === "CONFLICTING" || /conflict/i.test(String(onHead.error ?? ""));
        why = conflicts
          ? "conflicts with main: outside APM, so nobody syncs it; update the branch yourself or close it"
          : `GitHub refused the merge: ${why}; outside APM, so nobody updates it`;
      }
    } else if (unconfirmed) {
      [stage, code, why] = ["syncing", "syncing", `GitHub made a new head ${short(pr.headRefOid)}; the engine confirms it is the sync`];
      step = { n: 1, of: MERGE_STEPS, doing: "syncing with main" };
    } else if (onHead?.awaiting && (gate.ok || ["checks-pending", "no-checks"].includes(gate.code))) {
      // Queued only while the gate still holds: a maintainer's later words or red checks since the request fall through to their own hold.
      [stage, code, why] = ["syncing", "syncing", `the engine asked GitHub to merge ${pr.baseRefName ?? "the default branch"} into the branch (${onHead.behind ?? "?"} commit(s) behind)`];
      step = { n: 1, of: MERGE_STEPS, doing: "syncing with main" };
    } else if (sync && ["checks-pending", "no-checks"].includes(gate.code)) {
      // The engine's own sync landed and CI runs on the synced head: still the engine's merge, so it stays queued.
      [stage, code, why] = ["syncing", "syncing", `waiting for the checks on the synced head ${short(pr.headRefOid)}`];
      step = { n: 2, of: MERGE_STEPS, doing: `waiting for CI on ${pr.headRefOid.slice(0, 7)}` };
    } else if (onHead?.state === "waiting" && Date.parse(onHead.until) > now) {
      stage = "backing-off";
      code = "backoff";
      why = `the merge failed: ${onHead.error ?? "transient error"}`;
      attempts = onHead.attempts ?? null;
      until = onHead.until;
    } else if (gate.ok && onHead?.freshFails) {
      // The compare of the head with the default branch failed: the head holds the queue until it answers.
      [stage, code, why] = ["held", "freshness-unknown", `cannot tell whether head ${short(pr.headRefOid)} is behind ${pr.baseRefName ?? "the default branch"}: ${onHead.error ?? "no answer"} (${onHead.freshFails} failed)`];
    } else if (partial && (gate.ok || ["later-words", "no-approval", "verifier-fail", "verifier-needs-user"].includes(gate.code))) {
      // The snapshot cut this PR's comments and the merge step did not read the rest this tick: the verdict (and the
      // maintainer's later words) cannot be judged, so the record does not claim a stage that depends on them.
      stage = "unknown";
      why = "the snapshot's comments on this PR are partial; the verifier's verdict could not be read this tick";
    } else if (gate.code === "no-approval") {
      // Unapproved: the approval is the only thing missing only when nothing else holds the PR. Otherwise the first
      // hold someone else clears, in the order a merge would meet them, is the entry's reason.
      const other = unapprovedHold(engine, pr, { gate, items: items.get(pr.number) ?? pr.comments ?? [], now, askSettled, askOpen });
      if (other) [stage, code, why] = ["waiting", other.code, other.why];
      else {
        [code, why] = [gate.code, gate.why];
        stage = approvedHead && approvedHead !== pr.headRefOid ? "stale-approval" : "awaiting-approval";
        if (stage === "stale-approval") why = `approved older commit ${short(approvedHead)}; needs approval on head ${short(pr.headRefOid)}`;
      }
    } else if ((conflict = conflictHold(engine, pr, gate.code))) {
      [stage, code, why] = ["waiting", conflict.code, conflict.why];
    } else if (!gate.ok) {
      // The gate meets the missing verdict first, but a verifier never starts on a red head: red checks are the hold.
      const redFirst = outside && gate.code === "no-verdict" && ciState(pr) === "red";
      code = redFirst ? "checks-red" : gate.code;
      why = redFirst ? `checks failed on head ${short(pr.headRefOid)}` : gate.why;
      stage = gate.wait ? "waiting" : "held";
    } else {
      const hold = implementerHoldOf(engine, pr);
      const verifier = !gate.verdict || gate.verdict === WAIVED_VERDICT ? runningVerifier(engine, pr) : null;
      // What the implementer or a running verifier still owes comes first: such a PR cannot merge when a pause or hold lifts.
      if (hold) [stage, code, why] = ["waiting", hold.code, hold.why];
      else if (verifier) [stage, code, why] = ["waiting", "verifier-running", `the verifier is still checking head ${short(pr.headRefOid)}`];
      else if (held.has(pr.number) || held.has(n)) [stage, code, why] = ["held", "runtime-hold", "a runtime hold on the PR or its issue"];
      else if (pause) [stage, code, why] = ["held", "paused", pause];
      else [stage, why] = ["next", "ready: merges when its turn comes"];
    }
    const prItems = items.get(pr.number) ?? pr.comments ?? [];
    const vInfo = verdictInfoFor(prItems, pr.headRefOid, config);
    const info = code ? HOLDS[code] : null;
    // Nobody syncs or fixes a branch outside APM: the hold names who acts and shows in "Needs you".
    const stuck = outside && (code === "conflicting" || code === "checks-red") ? OUTSIDE_HOLDS[code] : null;
    if (stuck) why = stuck.why(pr);
    const entry = {
      pr: pr.number, issue: n, title: pr.title ?? null, head: pr.headRefOid ?? null, approvedHead, approvedBy: approval?.by ?? null, approvedVia: approval ? approvedVia : null,
      verdictAt: vInfo?.at ?? null, verdictRun: vInfo?.run ?? null,
      outside, linkedBy, ...(manual ? { manual: true } : {}), linkedIssue: linkedBy ? link.issue : null, duplicateOf: dups.get(pr.number) ?? [],
      decision: (["verifier-needs-user", "refused"].includes(code) || stuck
        ? openDecisions(engineState(engine)).find((d) => d.kind === "ask" && d.target === `pr-${pr.number}`)?.id
        : code === "implementer-needs-user" && n
          ? openDecisions(engineState(engine)).find((d) => d.kind === "ask" && d.target === `issue-${n}`)?.id
          : null) ?? null,
      stage, why, clears: stuck?.clears ?? info?.clears ?? null, needsYou: Boolean(stuck || info?.needsYou || (code === "refused" && !n)), step, attempts, until, ...(stage === "unknown" ? { partial: true } : {}),
    };
    // A held entry is queued only when its hold is one the maintainer answers and nothing else stands in the way.
    const queued = stage === "merging"
      || (pr.mergeable !== "CONFLICTING" && (["next", "backing-off", "syncing"].includes(stage) || (stage === "held" && approvedHead === pr.headRefOid && (gate.ok || (code === "blocked" && blockedOnlyByLabel(pr, gate, { config, snap, items: items.get(pr.number) ?? pr.comments ?? [], now }))))));
    if (queued) entries.push({ ...entry, enqueuedAt: enqueuedAtOf(prevQueue, entry.pr, approval, now) });
    else holds.push({ ...entry, code });
  }
  const dayMerged = engine.state.events.since(now - LOCAL_DAY_MS, ["merged"]).map((e) => Date.parse(e.at)).filter(Number.isFinite);
  return { v: 2, at: new Date(now).toISOString(), snapshotAt: snap?.at ?? null, paused: pause, prs: fifo(entries), holds, recent: recentRemovals(engine.state, now), dayMerged, recentMerged: recentMergedRecord(engine.state, now, prevQueue?.recentMerged) };
}

// When a PR joined the queue: the time it had in the previous record while it stays queued; a PR new to a v2 record
// (first sight, or back after a removal) joins now, at the tail; without a v2 record (restart, missing, unreadable or
// v1) the time of its newest maintainer approval, so a rebuild orders by approval time.
function enqueuedAtOf(prev, pr, approval, now) {
  const entry = (prev?.prs || []).find((e) => e.pr === pr);
  if (entry?.enqueuedAt) return entry.enqueuedAt;
  // Not in a v2 record: it enters now (a PR back after a removal joins at the tail).
  if (!entry && prev?.v >= 2) return new Date(now).toISOString();
  const at = Date.parse(approval?.at ?? "");
  return new Date(Number.isNaN(at) ? now : at).toISOString();
}
// The queue's order: by enqueuedAt, the PR number breaking ties; each entry gets its 1-based position.
export function fifo(entries) {
  return entries
    .sort((a, b) => String(a.enqueuedAt).localeCompare(String(b.enqueuedAt)) || a.pr - b.pr)
    .map((e, i) => ({ ...e, position: i + 1 }));
}
// The PRs that left the queue in the last RECENT_MERGES_MS, with the reason (the `merge.queue.removed` events).
const recentRemovals = (state, now) =>
  state.events.since(now - RECENT_MERGES_MS, ["merge.queue.removed"]).map((e) => ({ pr: e.pr, issue: e.issue ?? null, reason: e.reason, at: e.at }));

// Whether a Blocked PR would be queued if the label did not stand in the way: approved head, green checks, no verdict against it.
function blockedOnlyByLabel(pr, gate, { config, snap, items, now }) {
  if (gate.code !== "blocked") return false;
  const strip = (x) => (x?.labels ? { ...x, labels: x.labels.filter((l) => (l.name ?? l) !== "Blocked") } : x);
  const n = issueNumberOf(pr, config);
  const open = { ...snap, issues: (snap?.issues || []).map((i) => (i.number === n ? strip(i) : i)) };
  return mergeGate(strip(pr), { config, snap: open, items, now }).ok;
}

export const readMergeQueue = (state) => state.doc("merge-queue").get(null);
// Why a PR that was queued is not any more: conflict, new-head, checks-red, verifier-fail, approval-withdrawn, refused,
// closed or other. `hold` is its entry in holds (undefined: none), `pr` the open PR in the snapshot (undefined: closed).
// `rec` is the PR's merges.json record: a head it pinned as GitHub's own sync is no foreign push, so the hold's own reason counts.
function removalReason(was, hold, pr, rec) {
  if (!pr) return "closed";
  if (pr.mergeable === "CONFLICTING" || hold?.code === "conflicting") return "conflict";
  if (was.head && pr.headRefOid && was.head !== pr.headRefOid && !syncOf(rec, pr)) return "new-head";
  if (hold?.code === "checks-red") return "checks-red";
  if (hold?.code === "verifier-fail") return "verifier-fail";
  if (hold?.code === "refused") return "refused";
  if (hold?.code === "blocked") return "blocked";
  if (["no-approval", "later-words"].includes(hold?.code)) return "approval-withdrawn";
  return "other";
}
const QUEUE_STAGES = ["merging", "syncing", "next", "backing-off", "held"];
// The steps of the engine's own merge of an approved PR: sync with main, wait for CI on the synced head, merge.
const MERGE_STEPS = 3;

// Writes the record. A PR that was queued in the previous record and is not any more gets one `merge.queue.removed` event
// with its reason, unless it merged. A PR whose comments were cut this tick keeps the place it had: partial data adds
// and removes nobody, so the events do not flap. A dry run writes nothing.
export function recordMergeQueue(engine, snap, opts = {}) {
  const queue = mergeQueue(engine, snap, opts);
  if (engine.dryRun) return queue;
  // A v1 record listed every PR in prs, and gave `held` to every hard gate failure: from a v1 record only the stages that
  // were always queued count as having been in the queue.
  const { state } = engine;
  const prev = readMergeQueue(state);
  const counted = prev?.v >= 2 ? QUEUE_STAGES : QUEUE_STAGES.filter((s) => s !== "held");
  const before = (prev?.prs || []).filter((e) => counted.includes(e.stage));
  const now = opts.now ?? engine.now();
  let keptPartial = false;
  for (const was of before) {
    if (queue.prs.some((e) => e.pr === was.pr)) continue;
    const hold = queue.holds.find((e) => e.pr === was.pr);
    if (hold?.stage === "unknown") {
      queue.prs.push(was);
      queue.holds = queue.holds.filter((e) => e !== hold);
      keptPartial = true;
      continue;
    }
    const merged = (opts.outcomes || []).some((o) => o.pr === was.pr && o.state === "merged") || mergedSince(state, now).some((e) => e.pr === was.pr);
    if (merged) continue;
    const pr = (snap?.prs || []).find((p) => p.number === was.pr);
    state.events.append({ kind: "merge.queue.removed", pr: was.pr, issue: was.issue ?? null, head: was.head ?? null, reason: removalReason(was, hold, pr, readMerge(state, was.pr)) }, now);
  }
  // One `merge.queue.added` per PR that was not queued in the previous record (a new entry, or one back after a removal).
  for (const e of queue.prs) {
    if (!before.some((w) => w.pr === e.pr)) state.events.append({ kind: "merge.queue.added", pr: e.pr, issue: e.issue ?? null, head: e.head ?? null }, now);
  }
  if (keptPartial) queue.prs = fifo(queue.prs);
  state.doc("merge-queue").set(queue);
  return queue;
}
// The `merged` events of the last RECENT_MERGES_MS, oldest first.
const mergedSince = (state, now) => state.events.since(now - RECENT_MERGES_MS, ["merged"]);
// The `merged` tail: the newest n merges, newest first, whatever their age. The panel polls often and the files backend
// reads one file per day, so the window grows (1 day, 30 days, all) and stops once n merges are found.
const TAIL_WINDOWS_MS = [86_400_000, 30 * 86_400_000, Infinity];
export function recentMerges(state, now = Date.now(), n = 2) {
  let events = [];
  for (const w of TAIL_WINDOWS_MS) {
    events = state.events.since(Number.isFinite(w) ? now - w : 0, ["merged"]);
    if (events.length >= n) break;
  }
  return events.slice(-n).reverse().map((e) => ({ pr: e.pr, issue: e.issue ?? null, title: e.title ?? null, sha: e.sha ?? null, at: e.at }));
}

// The record's `recentMerged`: every merge of the last RECENT_MERGES_MS and at least the 2 newest, newest first. The view
// reads it, so it reads no event log. The tick rebuilds it from the events of the window; with fewer than 2 merges in the
// window it fills the tail from the previous record's list, so the tick never scans the history. Only a previous record
// without the field (an older engine) takes the full `recentMerges` scan, once. `recordMerged` adds each new merge.
const TAIL_MIN = 2;
function recentMergedRecord(state, now, prevList) {
  const inWindow = mergedSince(state, now).reverse().map(mergedEntry);
  if (inWindow.length >= TAIL_MIN) return inWindow;
  if (!Array.isArray(prevList)) return recentMerges(state, now, TAIL_MIN);
  const key = (e) => `${e.pr}@${e.sha}`;
  const seen = new Set(inWindow.map(key));
  const fill = prevList.filter((e) => !seen.has(key(e)));
  return [...inWindow, ...fill].slice(0, TAIL_MIN);
}
const mergedEntry = (e) => ({ pr: e.pr, issue: e.issue ?? null, title: e.title ?? null, sha: e.sha ?? null, at: e.at });
// The record's list with one new merge in front: the entries older than the window stay only inside the 2 newest.
export function addRecentMerged(list, entry, now) {
  const kept = [entry, ...(Array.isArray(list) ? list : [])];
  return kept.filter((e, i) => i < TAIL_MIN || Date.parse(e.at) >= now - RECENT_MERGES_MS);
}

// What the panel and `apm-flow status` show: the record from the last tick, without the PRs that merged in the last
// RECENT_MERGES_MS (the record keeps a merged PR as `merging` until a later snapshot shows it closed), plus the `merged`
// tail. Both come from the record's `recentMerged`, with no event read. A record from an older engine has no such field
// and shows an empty tail until the next tick. The merge step and the queue events read the raw record, not this view.
// Null without a record.
export function queueView(state, now = Date.now()) {
  const queue = readMergeQueue(state);
  if (!queue) return null;
  const { recentMerged, ...rest } = queue;
  const list = Array.isArray(recentMerged) ? recentMerged : [];
  const merged = new Set(list.filter((e) => Date.parse(e.at) >= now - RECENT_MERGES_MS).map((e) => e.pr));
  const prs = merged.size ? fifo((rest.prs || []).filter((e) => !merged.has(e.pr))) : rest.prs;
  return { ...rest, prs, merged: list.slice(0, TAIL_MIN) };
}

// The status text of the record (+ its `merged` tail): the section `apm-flow status` prints.
export function formatMergeQueue(q, now = Date.now()) {
  const age = q.snapshotAt ? `${Math.max(0, Math.round((now - Date.parse(q.snapshotAt)) / 1000))}s old at the last merge pass` : "no snapshot";
  const lines = [`Merge queue (snapshot ${age}${q.paused ? `; ${q.paused}` : ""}):`];
  for (const e of q.prs || []) {
    const approved = e.approvedHead ? ` approved ${short(e.approvedHead)}${e.approvedBy ? ` by ${e.approvedBy}` : ""}` : "";
    const retry = e.attempts ? ` attempt ${e.attempts}/${MERGE_ATTEMPTS}${e.until ? ` until ${e.until}` : ""}` : "";
    const outside = e.outside ? ` [outside APM: ${e.linkedBy === "closes" && !e.manual ? `verifier via #${e.linkedIssue}` : "no implementer, no verifier"}]` : "";
    const dup = e.duplicateOf?.length ? ` [duplicate of ${e.duplicateOf.map((p) => `PR #${p}`).join(", ")}]` : "";
    const step = e.step ? ` [step ${e.step.n}/${e.step.of}: ${e.step.doing}]` : "";
    lines.push(`  ${e.position ? `${e.position}. ` : ""}PR #${e.pr}  ${e.stage}${e.needsYou ? " (needs you)" : ""}${step}: ${e.why}${e.clears ? `; clears when ${e.clears}` : ""} [head ${short(e.head)}${approved}]${retry}${outside}${dup}`);
  }
  if (!q.prs?.length) lines.push("  (none)");
  if (q.merged?.length) lines.push("Recently merged:", ...q.merged.map((m) => `  PR #${m.pr}${m.issue ? ` (#${m.issue})` : ""} at ${short(m.sha)}, ${m.at}`));
  return lines.join("\n");
}
