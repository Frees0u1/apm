// The handover PR label check (workflow/spec/engine.md, "Handover PR sync"). A handover moves the issue and its PR
// together (publisher.mjs). When the PR was missed (the report named no PR), the issue is in DesignReview or
// PendingReview while its open PR is still Working, so the maintainer's review list and the supervisor watch, which read
// the PR label, do not show it. Each tick this step labels such a PR like its issue when that is safe, and otherwise
// records a `handover-pr-drift` stall that names the reason. A stall whose drift ended is cleared.
import { labelNames, rawLabelNames } from "../../../shared/queue-order.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { phaseOf } from "../../../shared/markers.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { hasManualLabel, STATES } from "../protocol.mjs";
import { snapshotGh } from "./snapshot.mjs";
import { workFacts } from "./blocked.mjs";
import { openPrForIssue } from "./link.mjs";
import { runtimeGates } from "./admit.mjs";
import { clearStall, readStalls, recordStall } from "./stalls.mjs";

const DRIFT = "handover-pr-drift";
const driftKey = (issue) => `${DRIFT}:${issue}`;

// What a PR must look like before it takes the issue's label: its draft state and its newest phase marker.
const EXPECTED = { DesignReview: { draft: true, phase: "design-review" }, PendingReview: { draft: false, phase: "awaiting-approval" } };

// The newest phase marker in the PR's comments, or null.
function newestPhase(gh, pr) {
  const phased = gh.issueItems(pr.number).filter((i) => phaseOf(i.body)).sort((a, b) => String(a.at).localeCompare(String(b.at))).at(-1);
  return phased ? phaseOf(phased.body) : null;
}

// Working, or no state label at all (the implementer skipped `pr-label Working`).
const stateless = (pr) => {
  const names = labelNames(pr);
  return names.includes("Working") || !names.some((l) => STATES.includes(l));
};

// The snapshot may lag: a PR that got Manual or a state label since must stay as it is. Returns the setState opts with
// the labels just read, or null when the PR must not move (also when the read fails).
function unlabeledNow(gh, number) {
  let live;
  try {
    live = gh.json("api", `repos/{owner}/{repo}/issues/${number}`);
  } catch (e) {
    ignore("without the current labels, an unlabeled PR does not move", e);
  }
  if (!live || hasManualLabel(live) || labelNames(live).some((l) => STATES.includes(l))) return null;
  return { have: rawLabelNames(live) };
}

const driftReason = (issue, label, pr, phase) => {
  const want = EXPECTED[label];
  const has = `${pr.isDraft ? "a draft" : "ready for review"}, and its newest phase marker is ${phase ? `apm:${phase}` : "missing"}`;
  const now = labelNames(pr).includes("Working") ? "is still Working" : "has no state label";
  return `#${issue} is ${label}, but PR #${pr.number} ${now} and cannot take that label by itself: it is ${has} (it needs ${want.draft ? "a draft" : "ready for review"} and apm:${want.phase})`;
};

// The open issues in a handover state that a tick may touch (not Manual, Epic, held or paused), each with its state.
function candidates(engine, snap) {
  const held = engine.store ? runtimeGates(engine.store).held : [];
  const paused = engine.store ? pausedWork(engine.store) : [];
  return (snap.issues || []).flatMap((issue) => {
    const labels = labelNames(issue);
    const label = ["DesignReview", "PendingReview"].find((s) => labels.includes(s));
    const skipped = !label || hasManualLabel(issue) || labels.includes("Epic") || held.some((h) => h.issue === issue.number) || paused.some((p) => p.issue === issue.number);
    return skipped ? [] : [{ issue: issue.number, label }];
  });
}

const acceptedDesign = (label, pr, phase) => label === "DesignReview" && !pr.isDraft && phase === "design-review";

// Record once: a new record each tick would reset the stall's age and raise a new stall event every time.
function recordDrift(state, { issue, pr, reason }, now) {
  const known = readStalls(state).some((s) => s.key === driftKey(issue) && s.pr === pr.number && s.reason === reason);
  if (!known) recordStall(state, { key: driftKey(issue), kind: DRIFT, role: "implementer", issue, pr: pr.number, reason }, now);
}

// Returns the PRs it labeled: [{ issue, pr, state }]. A dry run labels nothing and records nothing.
export function syncHandoverPrs(engine, snap) {
  if (!snap || !engine.gh || engine.dryRun) return [];
  const { state, config } = engine;
  const { live } = workFacts({ dir: engine.dir, state });
  const gh = snapshotGh(engine.gh, snap);
  const held = engine.store ? runtimeGates(engine.store).held : [];
  const now = engine.now();
  const drifting = new Set();
  const moved = [];
  for (const { issue, label } of candidates(engine, snap)) {
    const want = EXPECTED[label];
    const pr = openPrForIssue(snap.prs, issue, config, { preferDraft: want.draft });
    // A PR with no state label is treated like a Working one; any other state label leaves it as it is.
    if (!pr || !stateless(pr) || hasManualLabel(pr) || held.some((h) => h.pr === pr.number)) continue;
    // Work is about to start or end on it: change nothing, and keep a stall already recorded until the work is done.
    if (live(issue, pr.number)) {
      drifting.add(issue);
      continue;
    }
    const phase = newestPhase(gh, pr);
    const working = labelNames(pr).includes("Working");
    if (Boolean(pr.isDraft) === want.draft && phase === want.phase) {
      const opts = working ? {} : unlabeledNow(engine.gh, pr.number);
      if (!opts) continue;
      engine.gh.setState(pr.number, STATES, label, opts); // lifecycle: sync-handover-pr
      moved.push({ issue, pr: pr.number, state: label });
      continue;
    }
    // An accepted design (board.ts acceptDesign): the PR is Ready for review and Working, its newest marker still
    // apm:design-review, and the issue stays DesignReview until the implementer claims it. That is no drift. A PR with
    // no state label never got Working, so it is not an accepted design.
    if (working && acceptedDesign(label, pr, phase)) continue;
    drifting.add(issue);
    recordDrift(state, { issue, pr, reason: driftReason(issue, label, pr, phase) }, now);
  }
  for (const s of readStalls(state)) if (s.kind === DRIFT && !drifting.has(s.issue)) clearStall(state, s.key, now, "the PR label matches its issue, or the work moved on");
  return moved;
}
