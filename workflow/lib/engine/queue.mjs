// The durable job queue and fill (moved from tick.mjs): enqueue jobs, check their target against the snapshot, start
// admitted jobs, dispatch bound implementer turns, and promote Backlog issues.
import { labelNames } from "../../../shared/queue-order.mjs";
import { conditionMet } from "../config/runtime.mjs";
import { backlogCandidates, issueFromBranch, marker, STATES } from "../protocol.mjs";
import { parseTarget, roleProviders } from "../providers.mjs";
import { admit, capacityFor, isNewWork, orphanSlots, pinnedStallReason, gatherAdmitContext, maxOpenIssuesFor, preferenceOf, runtimeGates } from "./admit.mjs";
import { hostStartsLeft, recordHostStart } from "./host-load.mjs";
import { checkVerifierStartHead, startHold } from "./delivery.mjs";
import { openDecisions } from "./decisions.mjs";
import { mergedChecker } from "./merge.mjs";
import { discardClosedSyncMainTurn } from "./post-merge.mjs";
import { answeredAt, readyFromSnapshot, readySplit, waitingIssues } from "./planning.mjs";
import { jobKey } from "./reviews.mjs";
import { issueNeedsBrowser, planState } from "../plan.mjs";
import { parkedWork } from "../parked.mjs";
import { handbackHold, isHandbackCard, postQueuedEvent } from "./asks.mjs";
import { loopCardOpen } from "./verifier-loop.mjs";
import { backlogBudget, readUsage, readUsageHistory } from "./quota.mjs";
import { recoveryProviderStatus } from "./recovery.mjs";
import { activeByRole, listRuns, readRun } from "./runs.mjs";
import { activeBindings, clearRefusal, setRefusal, turnOver, dropStale, endTurn, eventFromJob, listBindings, overBudget, planTurn, postEvent, readBinding, recordBrowser, sourceOf, stallBinding } from "./implementers.mjs";
import { readQueue } from "./store.mjs";
import { engineState, stateOf } from "./state/index.mjs";
import { launch } from "./launch.mjs";
import { getFollowUp } from "./follow-ups.mjs";
import { makeDuplicateChecker, openDuplicateAsk } from "./duplicate-work.mjs";


// The durable job queue: jobs routing made (a verifier to start, a retry) survive a refusal (capacity, quota, a hold)
// and are tried again every tick. A job refused because the same run is already live is dropped.
const PR_ROLES = ["verifier", "reviewer"];
// A queued job (a retry, or any job queued before the snapshot) whose issue or PR is still missing from a snapshot taken
// this long after it was queued is dropped: the work was closed meanwhile (a verifier queued for a PR that has merged), or
// it is a migrated v1 run of closed work. Until then it waits, so a snapshot that lags behind GitHub drops nothing.
export const GONE_GRACE_MS = 2 * 60_000;
// `where`: the engine's state object, or the state directory (callers outside the state interface still pass it).
export const editQueue = (where, edit) => stateOf(where).queue.update((cur) => ({ v: 1, jobs: edit(cur?.jobs || []) })).jobs;
export function enqueueJobs(where, jobs, now = Date.now()) {
  if (!jobs.length) return readQueue(where);
  return editQueue(where, (q) => {
    const next = [...q];
    for (const job of jobs) {
      const key = jobKey(job);
      const at = next.findIndex((entry) => entry.key === key);
      if (at < 0) next.push({ key, job, at: new Date(now).toISOString(), reasons: [] });
      // A maintainer-approved job replaces the same job still waiting without approval; a person's start replaces an agent's (it lifts a stall).
      else if ((job.approvedDecision && !next[at].job.approvedDecision) || (sourceOf(job) === "maintainer" && sourceOf(next[at].job) === "agent")) next[at] = { ...next[at], job: { ...next[at].job, ...job }, reasons: [] };
    }
    return next;
  });
}

// A queued job's target against the open snapshot. A PR role queued with only its issue takes the issue's open PR from
// its branch. Returns { job, gone }: gone names why the work is no longer open.
export function openTarget(job, snap, config) {
  if (PR_ROLES.includes(job.role) && !job.pr && job.issue) {
    const pr = snap.prs.find((p) => p.headRefName === `${config.branchPrefix}${job.issue}`);
    if (!pr) return { job, gone: `#${job.issue} has no open PR` };
    job = { ...job, pr: pr.number };
  }
  if (job.pr && !snap.prs.some((p) => p.number === job.pr)) return { job, gone: `PR #${job.pr} is not open`, checked: job.pr };
  if (!job.pr && job.issue && !snap.issues.some((i) => i.number === job.issue)) return { job, gone: `#${job.issue} is not open`, checked: job.issue };
  return { job, gone: null };
}

// The candidate filters that `fill`, `promoteBacklog` and `dispatchOrder` share, so the order the board shows cannot drift
// from what the engine does.

// The Ready issues in queue order, split into bound ones (an implementer already holds the issue: it gets a turn) and
// fresh ones (a valid plan, no implementer: new work for admission). An issue without a valid plan waits for its planner
// (planning.mjs); the plan gate would refuse it anyway.
function readyWork(engine, snap, runs) {
  const out = { bound: [], fresh: [] };
  const bound = new Set(listBindings(engine.state).map((b) => b.issue));
  for (const i of readyFromSnapshot(snap, engine.config, runs, { waiting: waitingIssues(engine, runs), bound })) {
    const binding = readBinding(engine.state, i.number);
    if (binding) out.bound.push({ issue: i, binding });
    else if (planState(i, engine.config).ok) out.fresh.push(i);
  }
  return out;
}

// The issue and PR numbers an operator holds.
const heldOf = (gates) => new Set(gates.held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));

// The issues a `defer` entry keeps back until its condition holds.
function deferredOf(engine, snap) {
  const deferred = new Set();
  if (!engine.store) return deferred;
  const byNumber = new Map(snap.issues.map((i) => [i.number, i]));
  for (const e of engine.store.runtime({ kind: "defer" })) {
    const iss = byNumber.get(e.issue);
    if (iss && conditionMet(e.until, labelNames(iss))) continue;
    deferred.add(e.issue);
  }
  return deferred;
}

// The issues Backlog promotion skips: held, deferred, promoted since the snapshot, and waiting for the maintainer.
function backlogSkip(engine, snap, runs, gates) {
  const held = heldOf(gates);
  const deferred = deferredOf(engine, snap);
  const snapAt = Date.parse(snap.at) || 0;
  const backlogNums = new Set(snap.issues.filter((i) => labelNames(i).includes("Backlog")).map((i) => i.number));
  const justPromoted = new Set(
    engineState(engine).events.read({ kind: "backlog.promote", since: snapAt })
      .filter((e) => e.issue && backlogNums.has(e.issue) && Date.parse(e.at) >= snapAt)
      .map((e) => e.issue),
  );
  const waiting = waitingIssues(engine, runs);
  return { held, deferred, justPromoted, waiting, skip: new Set([...held, ...deferred, ...justPromoted, ...waiting.keys()]) };
}

// The Backlog candidates in queue order: `eligible` is every one (with `plan: true` for those a planner must split),
// `candidates` those the engine may promote. `labeler` reads who added the Backlog label of an issue from someone else
// (a GitHub call, for the promoter only).
function backlogList(engine, snap, skip, { labeler = () => null } = {}) {
  const open = new Set(snap.issues.map((i) => i.number));
  const linked = new Set(snap.prs.map((p) => issueFromBranch(engine.config.branchPrefix, p.headRefName)).filter(Boolean));
  const eligible = backlogCandidates(snap.issues, {
    open, skip, linked, parked: parkedWork(snap.issues), dependsPattern: engine.config.dependsPattern, catalog: engine.config.labels,
    issueTypes: engine.config.issueTypes, exclude: engine.config.dispatch.backlog.exclude, trust: engine.config, labeler });
  return { eligible, candidates: eligible.filter((c) => !c.plan) };
}

// The order the engine takes new work from the Ready and Backlog lists, for the board (spec: workflow/spec/engine.md,
// dispatch-order.json). ready: the Ready issues `fill` offers to admission that are not held, deferred or waiting, in
// queue order. backlog: the issues `promoteBacklog` would promote, in order (empty when promotion is off). Capacity,
// quota and pauses decide only whether the engine takes anything, so they do not change this order. The helper makes no
// GitHub call: an issue from someone else that a maintainer labelled Backlog has no known labeller here, so it is not in
// the list (the board shows it below the listed ones).
export function dispatchOrder(engine, snap) {
  const runs = listRuns(engineState(engine));
  const gates = runtimeGates(engine.store ?? null);
  const held = heldOf(gates);
  const deferred = deferredOf(engine, snap);
  const waiting = waitingIssues(engine, runs);
  const ready = readySplit(readyWork(engine, snap, runs).fresh, engine.config, runs, { held, deferred, waiting, answered: (n) => answeredAt(engine, n) }).actionable.map((i) => i.number);
  const backlog = engine.config?.dispatch?.backlog?.enabled ? backlogList(engine, snap, backlogSkip(engine, snap, runs, gates).skip).candidates.map((c) => c.issue.number) : [];
  return { v: 1, at: snap.at, ready, backlog };
}

// The tick step: the record the board reads. A dry run writes none.
export function recordDispatchOrder(engine, snap) {
  if (!snap || engine.dryRun) return null;
  const order = dispatchOrder(engine, snap);
  engineState(engine).doc("dispatch-order").set(order);
  return order;
}

// 4. Fill capacity: route's jobs first, then ready work. Each job passes admit(); admitted ones are launched, or, with no
// launcher, announced once as a `ready` signal. Work refused for capacity is never announced. Without a
// launcher a queued job stays queued (and keeps its slot) until a run for it exists, so an ignored signal loses nothing.
export async function fill(engine, jobs, snap, { rateLimited = false, blocked, skillsDrift = engine.skillsDrift?.() ?? [], duplicateCheck = null } = {}) {
  const out = { started: [], admitted: [], refused: [], dropped: [] };
  const now = engine.now();
  const checkDuplicate = duplicateCheck ?? makeDuplicateChecker({ state: engineState(engine), gh: engine.gh ?? null, defaultBranch: snap?.defaultBranch ?? null, now, rateLimited });
  // An implementer follow-up (a revise, a turn of an issue that already has a bound implementer) is an event in the
  // issue's inbox, never a queued job of its own: the bound session takes it in its next turn (implementers.mjs).
  const toInbox = (job) => !engine.dryRun && job.role === "implementer" && job.issue && (job.pr || (job.phase && job.phase !== "implement") || readBinding(engine.state, job.issue));
  if (!engine.dryRun) {
    const rest = [];
    for (const j of jobs) {
      if (toInbox(j)) postEvent(engine.state, j.issue, eventFromJob(j), now);
      else rest.push(j);
    }
    jobs = rest;
    enqueueJobs(engineState(engine), jobs, now);
  }
  const done = new Set();
  // Queued implementer follow-ups (`apm-flow start`, a resumed hard off) go to their inbox too, unless their work closed.
  const queued = (engine.dryRun ? jobs.map((j) => ({ key: jobKey(j), job: j })) : readQueue(engineState(engine))).filter((entry) => {
    if (!toInbox(entry.job) || (snap && openTarget(entry.job, snap, engine.config).gone)) return true;
    postQueuedEvent(engine, entry.job, now);
    done.add(entry.key);
    return false;
  });
  const why = new Map();
  // The provider of each queued job as this tick read it: a hand-off can rewrite it before the tick writes its result.
  const readProvider = new Map(queued.map((e) => [e.key, e.job?.provider ?? null]));
  const open = snap ? new Set(snap.issues.map((i) => i.number)) : undefined;
  // Rebuilt whenever a job's check replaces the snapshot. Without a snapshot admission reads the open issues live
  // (engine.gh) and refuses a new start when it cannot.
  let parked = snap ? parkedWork(snap.issues) : undefined;
  const extra = {};
  const extraRuns = [];
  const fillRuns = listRuns(engineState(engine));
  const mergedByEngine = mergedChecker(engine.state, engine.now?.());
  const work = readyWork(engine, snap, fillRuns);
  // A bound issue back in Ready: a turn for its own implementer. Who changed the issue is not known here, so the
  // event is the engine's: it never lifts a stall (a stalled binding gets none; the maintainer's reply lifts it).
  for (const { issue: i, binding } of work.bound) {
    if (!engine.dryRun && !binding.stall) postEvent(engine.state, i.number, { key: `ready:${i.number}@${i.updated_at ?? ""}`, kind: "implement", source: "engine", text: `Issue #${i.number} is Ready again: continue it.` }, now);
  }
  const ready = work.fresh.map((i) => ({ role: "implementer", issue: i.number, phase: "implement", ready: true }));
  // Turns of bound implementers first: work in flight before new work.
  await dispatchTurns(engine, snap, out, extra, extraRuns, open, { skillsDrift, blocked });
  // The host start budget (host-load.mjs), read once for the tick: each new start or admission uses one.
  const hostStarts = hostStartsLeft(engine, now);
  let newStarts = 0;
  for (const entry of [...queued, ...ready.map((j) => ({ key: null, job: j }))]) {
    const { key } = entry;
    const probed = new Set();
    const providerStatus = recoveryProviderStatus(engine, engine.now(), { extraRuns, blocked: probed });
    let { job } = entry;
    // A follow-up job whose record was removed meanwhile is dropped: there is nothing left to ask.
    if (job.role === "follow-up" && !getFollowUp(engine.state, job.followUp)) {
      if (key) done.add(key);
      out.dropped.push({ job, reason: `follow-up ${job.followUp} was removed` });
      continue;
    }
    // A retry, or any job queued before this snapshot was taken (its target must show in it if the work is still open):
    // a verifier queued for a PR that has since merged must not start. A job queued this tick is taken as is.
    if (snap && key && (job.continuation || Date.parse(entry.at ?? snap.at) < Date.parse(snap.at))) {
      const t = openTarget(job, snap, engine.config);
      if (t.gone) {
        if (Date.parse(snap.at) - Date.parse(entry.at ?? snap.at) >= GONE_GRACE_MS) {
          done.add(key);
          out.dropped.push({ job, reason: t.gone });
        } else why.set(key, { reasons: [`${t.gone} (dropped unless the snapshot shows it by ${new Date(Date.parse(entry.at ?? snap.at) + GONE_GRACE_MS).toISOString()})`] });
        continue;
      }
      job = t.job;
    }
    // A verifier or reviewer job for a PR the engine merged: dropped, also when queued this tick on a pre-merge snapshot.
    if ((job.role === "verifier" || job.role === "reviewer") && job.pr && mergedByEngine(job.pr)) {
      if (key) done.add(key);
      out.dropped.push({ job, reason: `PR #${job.pr} was merged by the engine` });
      continue;
    }
    // The start hold (delivery.mjs): a red head drops a verifier job; anything else keeps the job waiting.
    let pr = snap
      ? (job.pr
          ? snap.prs.find((p) => p.number === job.pr) ?? null
          : job.issue && engine.config?.branchPrefix
            ? snap.prs.find((p) => issueFromBranch(engine.config.branchPrefix, p.headRefName) === job.issue) ?? null
            : null)
      : undefined;
    if (job.role === "verifier" && job.pr && pr?.headRefOid) {
      const checked = await checkVerifierStartHead(engine, job, pr, snap, { rateLimited });
      ({ snap, pr } = checked);
      parked = snap ? parkedWork(snap.issues) : undefined;
      if (checked.defer) { out.refused.push({ job, reasons: [checked.defer] }); if (key) why.set(key, { reasons: [checked.defer] }); continue; }
    }
    const hold = (job.role === "verifier" || job.role === "reviewer") && snap ? startHold(engine, snap, job) : null;
    if (hold) {
      out.refused.push({ job, reasons: [hold.why] });
      if (key && hold.red) {
        done.add(key);
        out.dropped.push({ job, reason: hold.why });
      } else if (key) why.set(key, { reasons: [hold.why] });
      continue;
    }
    const issueNum = job.issue ?? (pr && engine.config?.branchPrefix ? issueFromBranch(engine.config.branchPrefix, pr.headRefName) : null);
    const issue = snap && issueNum ? snap.issues.find((i) => i.number === issueNum) ?? null : undefined;
    const ctx = gatherAdmitContext(engine.config, engine.dir, { state: engine.state, store: engine.store ?? null, job, now: engine.now(), issue, pr, openIssues: open, parked, gh: snap ? null : engine.gh ?? null, requireParked: !snap, providerStatus, skillsDrift, duplicateChecker: checkDuplicate });
    for (const [role, n] of Object.entries(extra)) ctx.active[role] = (ctx.active[role] || 0) + n;
    if (hostStarts) ctx.hostStarts = { ...hostStarts, left: hostStarts.left - newStarts };
    const d = admit(job, ctx);
    // An admitted job that stays queued (no launcher) keeps no stale refusal. A job fixed to a provider that cannot take
    // work names the provider and the command that moves it.
    if (key) {
      const hints = handoffHint(key, job, d.reasons);
      why.set(key, { reasons: [...d.reasons, ...hints], reasonFacts: [...(d.reasonFacts ?? d.reasons.map(() => null)), ...hints.map(() => null)], selfClearing: d.selfClearing });
    }
    if (!d.ok) {
      if (ctx.completedDuplicate && !ctx.completedDuplicate.waived && !engine.dryRun && (issue || job.issue)) {
        openDuplicateAsk(engine, issue ?? { number: job.issue, title: ctx.issue?.title ?? "" }, ctx.completedDuplicate, engine.now());
      }
      flushQuotaRefusal(blocked, probed, d);
      out.refused.push({ job, reasons: d.reasons, reasonFacts: d.reasonFacts ?? d.reasons.map(() => null) });
      if (key && d.reasons.some((r) => r.startsWith("already running") || r.startsWith("manual:") || r.startsWith("duplicate:"))) done.add(key);
      continue;
    }
    // A hand-off moved this job after the tick read it: its admission judged the old provider. The next tick decides.
    if (key && providerMoved(engine, key, readProvider.get(key))) continue;
    if (isNewWork(job)) newStarts += 1;
    if (engine.launcher && !engine.dryRun) {
      if (key) done.add(key);
      if (isNewWork(job)) recordHostStart(engine, now);
      const run = await launch(engine, job, d, snap, { rateLimited });
      out.started.push({ job, run: run.run, state: run.state });
    } else {
      extra[job.role] = (extra[job.role] || 0) + 1;
      if (d.provider) extraRuns.push({ state: "queued", role: job.role, provider: d.provider, times: { admitted: new Date(engine.now()).toISOString() } });
      out.admitted.push({ job, decision: d });
    }
  }
  if (!engine.dryRun) editQueue(engineState(engine), (q) => q.filter((x) => !done.has(x.key)).map((x) => {
    if (!why.has(x.key) || (x.job?.provider ?? null) !== readProvider.get(x.key)) return x;
    const entry = why.get(x.key);
    return { ...x, reasons: entry.reasons, ...(Array.isArray(entry.reasonFacts) ? { reasonFacts: entry.reasonFacts } : {}), selfClearing: Boolean(entry.selfClearing) };
  }));
  return out;
}

// Whether the queued job `key` now has another provider than `provider`, the one the tick read (a hand-off in between).
function providerMoved(engine, key, provider) {
  if (engine.dryRun) return false;
  const cur = readQueue(engineState(engine)).find((e) => e.key === key);
  return Boolean(cur) && (cur.job?.provider ?? null) !== provider;
}

// The line a queued job gets when its fixed provider is why admit() refuses it (a pause, no quota, or out of the active
// profile): who it waits for and how the maintainer moves it (`engine handoff --job`, control.mjs).
function handoffHint(key, job, reasons) {
  if (!job.provider || preferenceOf(job)) return [];
  const waits = reasons.some((r) => r.startsWith(`paused: ${job.provider}`) || r.startsWith(`quota: ${job.provider}`) || r.startsWith("provider policy:"));
  return waits ? [`waits for ${job.provider}; move it: apm-flow engine handoff --job ${key}`] : [];
}

// The pools a running-turn estimate held back during one job's admission probe go to the tick's refresh set only when
// admit() refused that job for quota alone. A job that started, or one that another gate also refuses (role capacity,
// a hold), forces no refresh: a fresh read would not release it.
function flushQuotaRefusal(blocked, probed, decision) {
  if (!blocked || !probed.size || !decision.reasons.length) return;
  if (decision.reasons.every((r) => r.startsWith("quota:") || /^no \S+ provider available/.test(r))) for (const t of probed) blocked.add(t);
}

// The next turn of every bound implementer with events waiting (implementers.mjs): one turn at a time; events that
// arrived meanwhile are merged into it; events about an older head are dropped; a turn past a budget stalls the binding.
// The binding's pinned provider and model go with the job; admit() still applies capacity, pauses, holds and quota.
// A binding made before `browser` existed does not say that its work needs a browser: read the issue's plan in the
// snapshot, and save `browser: true` when it does, so a later stall or handoff of that issue knows. Work with no browser
// leaves the binding as it is.
function backfillBrowser(engine, snap, b, now) {
  if (b.browser === true || !snap || engine.dryRun) return b;
  const issue = snap.issues.find((i) => i.number === b.issue);
  return Array.isArray(issue?.items) && issueNeedsBrowser(issue, engine.config) === true ? recordBrowser(engine.state, b.issue, now) ?? b : b;
}

async function dispatchTurns(engine, snap, out, extra, extraRuns, open, { blocked, skillsDrift = engine.skillsDrift?.() ?? [] } = {}) {
  const now = engine.now();
  const prefix = engine.config?.branchPrefix || "";
  for (let b of listBindings(engine.state)) {
    b = backfillBrowser(engine, snap, b, now);
    if (b.turn) {
      const r = readRun(engineState(engine), b.turn.run);
      if (!turnOver(r)) continue;
      b = endTurn(engine.state, b.issue, b.turn.run, r?.result?.status ?? r?.state ?? "missing", now) ?? b;
    }
    if (b.stall || b.paused || b.wait || !b.inbox.length || (loopCardOpen(engineState(engine), b.issue) && b.inbox.every((e) => e.source !== "maintainer")) || openDecisions(engineState(engine)).some((d) => d.kind === "ask" && d.target === `issue-${b.issue}` && (isHandbackCard(d) || b.inbox.every((e) => e.source !== "maintainer")))) continue;
    if (snap && !snap.issues.some((i) => i.number === b.issue)) continue; // closed: stopClosedWork unbinds it
    const prObj = snap ? snap.prs.find((p) => (b.pr && p.number === b.pr) || (prefix && issueFromBranch(prefix, p.headRefName) === b.issue)) ?? null : undefined;
    const head = prObj?.headRefOid ?? null;
    const plan = planTurn(b, head);
    if (plan.stale.length) b = dropStale(engine.state, b.issue, plan.stale.map((e) => e.key), now) ?? b;
    if (!plan.events.length || await handbackHold(engine, snap, out, b, prObj, plan, now)) continue;
    const dropped = await discardClosedSyncMainTurn(engine, b, plan, prObj, head, now);
    if (dropped) {
      out.dropped.push(dropped);
      continue;
    }
    const over = overBudget(b, { events: plan.events, head });
    if (over) {
      stallBinding(engine.state, b.issue, over, now);
      continue;
    }
    const job = {
      role: "implementer", issue: b.issue, pr: prObj?.number ?? b.pr ?? null, phase: plan.kind, cause: plan.events[0].key,
      turn: { kind: plan.kind, head, events: plan.events },
      ...(b.provider ? { provider: b.provider, model: b.model, effort: b.thinking ?? null, pinned: true } : {}),
    };
    const issue = snap ? snap.issues.find((i) => i.number === b.issue) ?? null : undefined;
    const probed = new Set();
    const ctx = gatherAdmitContext(engine.config, engine.dir, { state: engine.state, store: engine.store ?? null, job, now, issue, pr: prObj, openIssues: open, providerStatus: recoveryProviderStatus(engine, now, { extraRuns, blocked: probed }), skillsDrift });
    for (const [role, n] of Object.entries(extra)) ctx.active[role] = (ctx.active[role] || 0) + n;
    const d = admit(job, ctx);
    if (!d.ok) {
      flushQuotaRefusal(blocked, probed, d);
      out.refused.push({ job, reasons: d.reasons, reasonFacts: d.reasonFacts ?? d.reasons.map(() => null) });
      const pinStall = pinnedStallReason(engine.config, ctx, b.provider, d.reasons); // only a model change ends it: a handoff decision; else the binding keeps the refusal's reasons
      if (!engine.dryRun) pinStall ? stallBinding(engine.state, b.issue, pinStall, now, { ask: "implementer-handoff" }) : setRefusal(engine.state, b.issue, { kind: plan.kind, reasons: d.reasons, reasonFacts: d.reasonFacts ?? d.reasons.map(() => null), selfClearing: d.selfClearing, pinWait: d.pinWait?.provider ?? null }, now);
      continue;
    }
    if (engine.launcher && !engine.dryRun) {
      const run = await launch(engine, job, d, snap);
      out.started.push({ job, run: run.run, state: run.state });
    } else {
      extra.implementer = (extra.implementer || 0) + 1; if (!engine.dryRun) clearRefusal(engine.state, b.issue, now);
      if (d.provider) extraRuns.push({ state: "queued", role: "implementer", provider: d.provider, times: { admitted: new Date(now).toISOString() } });
      out.admitted.push({ job, decision: d });
    }
  }
}

// 4b. Backlog promotion: after fill has started Ready work, promote eligible Backlog issues to Ready
// (with the existing one-line apm:promoted comment) when free implementer capacity and Backlog quota remain. The next
// tick starts them through the normal admission gates.
export async function promoteBacklog(engine, snap, filled = null, blocked, { duplicateCheck = null } = {}) {
  if (!snap || engine.dryRun || (!engine.launcher && !engine.promoteGh)) return [];
  if (!engine.config?.dispatch?.backlog?.enabled) return [];
  if (!engine.promoteGh && !engine.gh) return [];
  const now = engine.now();
  const gates = runtimeGates(engine.store ?? null);
  if (gates.paused.all || gates.paused.noNew) return [];

  const runs = listRuns(engineState(engine));
  const cap = capacityFor(engine.config, "implementer");
  const activeImpl = (activeByRole(runs).implementer || 0) + orphanSlots(engineState(engine), runs).length;
  const admittedImpl = (filled?.admitted || []).filter((a) => a.job?.role === "implementer").length;
  // A new issue also needs room under dispatch.maxOpenIssues (bindings in the active queue; waiting ones take none).
  const free = Math.max(0, Math.min(cap - activeImpl, maxOpenIssuesFor(engine.config) - activeBindings(engine.state, runs).length) - admittedImpl);
  if (free <= 0) return [];

  const { held, deferred, justPromoted, waiting, skip } = backlogSkip(engine, snap, runs, gates);

  // Ready work still waiting for a slot keeps Backlog out; dependent, deferred or held issues do not.
  const admittedIssues = new Set((filled?.admitted || []).filter((a) => a.job?.role === "implementer" && a.job.issue).map((a) => a.job.issue));
  const remainingReady = readySplit(readyFromSnapshot(snap, engine.config, runs, { waiting }), engine.config, runs, { held, deferred, waiting, answered: (n) => answeredAt(engine, n) }).actionable.filter((i) => !skip.has(i.number) && !admittedIssues.has(i.number));
  const maxPerRun = engine.config.dispatch.backlog.maxPerRun ?? cap;
  const room = Math.min(maxPerRun, free - remainingReady.length - justPromoted.size);
  if (room <= 0) return [];

  const st = engineState(engine);
  const usage = readUsage(st);
  const estimateBlocked = new Set();
  let cachedHistory = null;
  const history = () => (cachedHistory ??= readUsageHistory(st));
  const checkBudget = (plannedRuns) => {
    let b = backlogBudget(engine.config, usage, now, { pausedProviders: gates.paused.providers, runs: plannedRuns, blocked: estimateBlocked, history });
    if (b.ok && engine.providerStatus) {
      const avail = roleProviders(engine.config, "implementer").find((t) => {
        const paused = gates.paused.providers[t] ?? gates.paused.providers[parseTarget(t).provider] ?? null;
        if (paused) return false;
        return engine.providerStatus(t, { role: "implementer", startWork: true })?.available !== false;
      });
      if (!avail) b = { ok: false, note: "no implementer provider available" };
    }
    return b;
  };
  const plannedRuns = [
    ...runs,
    ...(filled?.admitted || [])
      .filter((a) => a.decision?.provider)
      .map((a) => ({ state: "queued", role: a.job?.role ?? "implementer", provider: a.decision.provider, times: { admitted: new Date(now).toISOString() } })),
  ];
  let budget = checkBudget(plannedRuns);
  const labeler = typeof engine.gh?.labeler === "function" ? (n) => engine.gh.labeler(n, "Backlog") : () => null;
  // A pool the estimate held back is refreshed only when the hold stops a Backlog issue that could be promoted.
  const flushBlocked = () => { for (const t of estimateBlocked) blocked?.add(t); };
  if (!budget.ok) {
    if (estimateBlocked.size && backlogList(engine, snap, skip, { labeler }).candidates.length) flushBlocked();
    return [];
  }

  const { eligible, candidates: ordered } = backlogList(engine, snap, skip, { labeler });
  if (!ordered.length) return [];
  const checkDuplicate = duplicateCheck ?? makeDuplicateChecker({ state: engineState(engine), gh: engine.gh ?? null, defaultBranch: snap?.defaultBranch ?? null, now });
  let writer = null;
  const prefix = engine.config.agentPrefix ? "[apm] " : "";
  const out = [];
  for (const c of ordered) {
    if (out.length >= room) break;
    const dup = checkDuplicate(c.issue);
    if (dup) {
      openDuplicateAsk(engine, c.issue, dup, now);
      continue;
    }
    if (!writer) {
      writer = typeof engine.promoteGh === "function" ? await engine.promoteGh() : (engine.promoteGh ?? engine.gh);
      if (!writer) return [];
    }
    if (out.length > 0) {
      budget = checkBudget(plannedRuns);
      if (!budget.ok) {
        flushBlocked();
        break;
      }
    }
    writer.setState(c.issue.number, STATES, "Ready"); // lifecycle: tick-promote
    const why = `rank ${c.rank} of ${eligible.length}: ${c.why}`;
    writer.comment(c.issue.number, `${marker("promoted")}\n${prefix}Picked from Backlog with capacity free; ${why}.`);
    st.events.append({ kind: "backlog.promote", issue: c.issue.number, title: c.issue.title ?? null, why, quota: budget.note, by: "engine" }, now);
    out.push({ issue: c.issue.number, title: c.issue.title ?? null, why, quota: budget.note });
    const picked = roleProviders(engine.config, "implementer").find((t) => budget.note.startsWith(`${t}: `));
    if (picked) plannedRuns.push({ state: "queued", role: "implementer", provider: picked, times: { admitted: new Date(now).toISOString() } });
  }
  return out;
}
