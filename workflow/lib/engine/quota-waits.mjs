// A run waiting for quota in a mixed profile, and the maintainer's way out of the wait. A suspended run keeps its target
// (the engine never steals it, so no work is done twice when its quota returns). After QUOTA_HANDOFF_AFTER_MS of waiting,
// or at once when the known quota reset is QUOTA_HANDOFF_FAR_RESET_MS away or more, when another provider of the run's
// role has quota now and is not paused, one maintainer-only `quota-handoff` card opens for the run:
// `Move to <provider>` per target (the same as `apm-flow engine handoff <run> --to <provider>`) or `Wait for <provider>`.
//   quotaWaitStep   a tick step, after the asks step. It dismisses the cards of runs that left `suspended`, opens the
//                   cards that are due, and carries out each answered card. Async like askStep: handOffRun is async and
//                   applyDecision (stalled.mjs) is not, so it only refuses an unauthorized answer there.
// A card opens once per run, whatever became of it: a `wait` answer or a second suspension opens no second one.
// A bound implementer's turn that waits in the inbox (no run: nothing suspended) because its pinned provider is paused or
// out of quota gets the same card on the same timing (also opening at once when the pinned provider's known pause end is
// QUOTA_HANDOFF_FAR_RESET_MS away or more), targeted at the issue and keyed by issue and provider; a `Move` answer
// re-pins the binding like an implementer-handoff answer. The card is dismissed when the turn no longer waits.
import { restartRunFresh, handOffRun, handoffTargets, pausesOn } from "./control.mjs";
import { allDecisions, answeredDecisions, dismissDecisions, markApplied, requestDecision } from "./decisions.mjs";
import { authorizedMaintainer } from "./asks.mjs";
import { runtimeGates } from "./admit.mjs";
import { parseTarget } from "../providers.mjs";
import { clearQuotaRejection, deliveryOf, queueReasonOf, recordQuotaRejection } from "./recovery.mjs";
import { freshSession, listBindings, moveImplementer, readBinding, refusalOf } from "./implementers.mjs";
import { providerFetchedAt, quotaCheck, quotaSettingsFor, readUsage, usageAvailable } from "./quota.mjs";
import { isActive, listRuns, readRun, updateRun } from "./runs.mjs";
import { engineState } from "./state/index.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { firstLine } from "../../../shared/helpers.mjs";

export const QUOTA_HANDOFF_AFTER_MS = 2 * 60 * 60 * 1000;
// A known quota reset at least this far away opens the card at once: the run would wait an hour or more anyway.
export const QUOTA_HANDOFF_FAR_RESET_MS = 60 * 60 * 1000;
export const QUOTA_HANDOFF = "quota-handoff";
const keyOf = (run) => `quota-handoff:${run}`;

// Reads the quota state once per step. The reader gives the latest known quota reset of the targets (epoch ms) that is
// still ahead, or null. A known reset is a reset the provider stated (`resetsAt` of the suspension, or of the pool's
// rejection still in force) or the reset of a usage window over the pause threshold. The backoff `retryAt` of a rejection
// with no stated reset is not a reset. Provider pause ends are read separately by `pauseEnds` for issue cards.
function quotaResets(engine, now) {
  const st = engineState(engine);
  const rejections = st.doc("quota-rejections").get({}) ?? {};
  const usage = readUsage(st);
  return (targets, resetsAt = null) => {
    const resets = [Date.parse(resetsAt ?? "")];
    for (const target of new Set(targets.filter(Boolean))) {
      const base = parseTarget(target).provider;
      for (const [pool, entry] of Object.entries(rejections)) {
        const mine = pool === target || pool === base || (target === base && parseTarget(pool).provider === base);
        if (mine && entry?.retryAt > now) resets.push(Date.parse(entry.resetsAt ?? ""));
      }
      const s = quotaSettingsFor(engine.config, target);
      const window = s.enabled ? quotaCheck(engine.config, usage, target, s.pausePercent, { now, weeklyPct: s.weeklyAskPercent }) : null;
      if (window?.over) resets.push(window.resetsAt ?? NaN);
    }
    const ahead = resets.filter((t) => Number.isFinite(t) && t > now);
    return ahead.length ? Math.max(...ahead) : null;
  };
}

// Reads active provider pauses once per step. Returns the latest pause end (epoch ms) still ahead for a target
// (matching the target and its base provider, like `pausesOn`), or null when no such pause applies, any matching pause
// has no valid `until`, or runtime entries cannot be read.
function pauseEnds(engine, now) {
  if (!engine.store) return () => null;
  let entries;
  try {
    entries = engine.store.runtime({ kind: "pause" });
  } catch (e) {
    ignore("unreadable runtime entries: pause end unknown", e);
    return () => null;
  }
  return (target) => {
    const keys = new Set([target, parseTarget(target ?? "").provider].filter(Boolean));
    let matched = false;
    let latest = null;
    for (const e of entries) {
      if (!e.provider || !keys.has(e.provider)) continue;
      const hasUntil = typeof e.until === "string";
      const ms = hasUntil ? Date.parse(e.until) : NaN;
      if (hasUntil && Number.isFinite(ms) && ms <= now) continue;
      matched = true;
      if (!hasUntil || !Number.isFinite(ms)) return null;
      if (latest === null || ms > latest) latest = ms;
    }
    return matched ? latest : null;
  };
}

// Due after the 2-hour wait, or at once when the known reset or pause end is far away.
const handoffDue = (since, reset, now) => now - since >= QUOTA_HANDOFF_AFTER_MS || (reset !== null && reset - now >= QUOTA_HANDOFF_FAR_RESET_MS);
const resetNote = (reset) => (reset !== null ? `, quota resets ${new Date(reset).toISOString()}` : "");
const pauseEndNote = (pauseEnd) => (pauseEnd !== null ? `, pause ends ${new Date(pauseEnd).toISOString()}` : "");

const modelOf = (r) => `${r.provider ?? "unknown"}${r.model ? `/${r.model}` : ""}`;

// A run that was resumed as a quota probe and has not settled yet (running, or ended and not yet collected): it may
// suspend again, so its card and a maintainer's answer wait for the outcome.
const settling = (r) => Boolean(r?.quotaProbe) && (isActive(r) || r.state === "ended");

// True when a pause names the target, its own or its base provider's (`pausesOn`, the check of a hand-off). A dispatch-wide
// pause or unreadable runtime entries do not change it: only a provider pause counts, so a target that stays paused when the
// dispatch-wide pause ends is never offered. Both cards share it.
function pausedFilter(engine) {
  const gates = runtimeGates(engine.store ?? null);
  return (t) => pausesOn(gates, t) !== "";
}

function freshOption(engine, paused, target, { since, now, run }) {
  const usage = readUsage(engineState(engine));
  if (paused(target) || !(Date.parse(providerFetchedAt(usage, target)) > since)) return null;
  if (!usageAvailable(engine.config, usage, target, now)) return null;
  return freshChoice(Boolean(run));
}

function freshChoice(run) {
  return {
    id: "fresh", label: "Continue here (fresh agent)",
    labelMsg: { key: "kit.decision.quotaHandoff.fresh.label" },
    effect: run ? "Restart this run on the same provider with a fresh agent" : "Start the waiting turn on the same provider with a fresh agent",
    effectMsg: { key: run ? "kit.decision.quotaHandoff.runFresh.effect" : "kit.decision.quotaHandoff.bindingFresh.effect" },
  };
}

function canOpen(known, key, fresh) {
  const old = known.filter((d) => d.key === key && d.status !== "superseded");
  return !old.length || (fresh && old.every((d) => d.status === "open" && !d.options.some((o) => o.id === "fresh")));
}

function availability(targets, fresh, provider, own) {
  const available = targets.map((t) => t.target);
  const details = available.map((target) => `${target} available`);
  if (fresh) {
    available.push(provider);
    details.push(`${own} available`);
  }
  return { proposed: available.join(" or "), details: details.join(", "), extra: fresh ? [fresh] : [] };
}

function titleOf(snap, issue, pr) {
  const item = snap?.issues?.find((i) => i.number === issue) ?? snap?.prs?.find((p) => p.number === pr);
  return item?.title ?? null;
}

// A run suspended as stale credentials (usage shows the pool available, the turn failed for quota) gets its card at once:
// the 2-hour rule and the need for another provider do not apply, because the run never resumes by itself. The key names
// the suspension (`observedAt`), so the card opens again after an earlier `wait` answer on the same run.
function openStale(engine, snap, run, { known, paused, now }) {
  const hold = run.suspension;
  const key = `quota-handoff:${run.run}@stale:${hold.observedAt}`;
  if (known.some((d) => d.key === key && d.status !== "superseded")) return null;
  const pool = hold.pool ?? run.provider;
  const targets = handoffTargets(engine, run, now).filter((t) => t.available && !paused(t.target)).slice(0, 8);
  const own = modelOf(run);
  const provider = parseTarget(run.provider ?? "").provider;
  const issue = run.ref?.issue ?? null;
  const pr = run.ref?.pr ?? null;
  const title = titleOf(snap, issue, pr);
  const options = targets.map((t, n) => ({
    id: `model-${n + 1}`, label: `Move to ${t.target}`,
    labelMsg: { key: "kit.decision.handoff.move.label", vars: { target: t.target } },
    effect: `cancels the waiting ${run.role} run ${run.run} and continues the work on ${t.target}`,
    effectMsg: { key: "kit.decision.quotaHandoff.runMove.effect", vars: { role: String(run.role), run: String(run.run), target: t.target } },
  }));
  const extra = paused(pool) ? [] : [freshChoice(true)];
  const { decision } = requestDecision(engineState(engine), {
    kind: QUOTA_HANDOFF, key, target: `run-${run.run}`, ref: { issue, pr }, run: run.run, maintainerOnly: true, ...(title ? { title } : {}),
    question: `The ${run.role} run ${run.run} failed with a quota error, but usage shows ${pool} available: its agent probably holds the credentials of an old account. Run \`apm-flow quota restored ${provider}\` after you sign in again, or choose below.`,
    questionMsg: { key: "kit.decision.quotaHandoff.stale.question", vars: { role: String(run.role), run: String(run.run), pool: String(pool), provider } },
    facts: { original: own, proposed: own, quota: `${own}: ${hold.detail ?? `${pool} quota exhausted`}; usage read ${hold.staleCredentials.usageFetchedAt} shows ${pool} available` },
    replaceOpen: true,
    options: [...options, ...extra, {
      id: "wait", label: `Wait for ${run.provider}`,
      labelMsg: { key: "kit.decision.handoff.wait.label", vars: { provider: String(run.provider) } },
      effect: `treats the error as a real quota wall: run ${run.run} waits on ${own} until the reset it reported`,
      effectMsg: { key: "kit.decision.quotaHandoff.staleWait.effect", vars: { run: String(run.run), own } },
    }],
    context: { provider: run.provider, run: run.run, role: run.role, issue, pr, stale: true, since: hold.since ?? hold.observedAt, targets: Object.fromEntries(options.map((o, n) => [o.id, targets[n].target])) },
  }, now);
  return decision.id;
}

async function openDue(engine, snap, now, resetOf) {
  const opened = [];
  const paused = pausedFilter(engine);
  const known = allDecisions(engineState(engine));
  for (const run of listRuns(engineState(engine), { state: "suspended" })) {
    const hold = run.suspension;
    if (!hold || run.goneAt) continue;
    if (await deliveryOf(engine, run) === "delivered") continue; // its agent has the resume message and works
    if (hold.staleCredentials) {
      const id = openStale(engine, snap, run, { known, paused, now });
      if (id) opened.push(id);
      continue;
    }
    // A `wait` answer on a stale-credentials card is the maintainer's choice to wait: the normal card is not asked again.
    // Only for this wait episode: a later wall of the same run (another `since`) gets its normal card.
    const episode = hold.since ?? hold.observedAt;
    if (known.some((d) => d.key.startsWith(`${keyOf(run.run)}@stale:`) && d.answer?.option === "wait" && d.context?.since === episode)) continue;
    const since = Date.parse(hold.since ?? hold.observedAt ?? "");
    // Only the pool that resume waits on (resumeStep checks hold.pool): a bare provider target would match every pool.
    const reset = resetOf([hold.pool ?? run.provider], hold.resetsAt);
    if (!Number.isFinite(since) || !handoffDue(since, reset, now)) continue;
    const targets = handoffTargets(engine, run, now).filter((t) => t.available && !paused(t.target)).slice(0, 8);
    const fresh = freshOption(engine, paused, hold.pool ?? run.provider, { since, now, run });
    if ((!targets.length && !fresh) || !canOpen(known, keyOf(run.run), fresh)) continue;
    const issue = run.ref?.issue ?? null;
    const pr = run.ref?.pr ?? null;
    const title = titleOf(snap, issue, pr);
    const own = modelOf(run);
    const sinceText = String(hold.since ?? hold.observedAt);
    const { proposed, details, extra } = availability(targets, fresh, run.provider, own);
    const options = targets.map((t, n) => ({
      id: `model-${n + 1}`, label: `Move to ${t.target}`,
      labelMsg: { key: "kit.decision.handoff.move.label", vars: { target: t.target } },
      effect: `cancels the waiting ${run.role} run ${run.run} and continues the work on ${t.target}`,
      effectMsg: { key: "kit.decision.quotaHandoff.runMove.effect", vars: { role: String(run.role), run: String(run.run), target: t.target } },
    }));
    const { decision } = requestDecision(engineState(engine), {
      // The target is the run's own: two waiting runs of one issue or PR each keep their card (an open card of the same kind
      // and target is superseded by a newer one).
      kind: QUOTA_HANDOFF, key: keyOf(run.run), target: `run-${run.run}`, ref: { issue, pr }, run: run.run, maintainerOnly: true, ...(title ? { title } : {}),
      question: `The ${run.role} run ${run.run} has waited for ${own} quota since ${sinceText}; ${proposed} has quota now.`,
      questionMsg: { key: "kit.decision.quotaHandoff.run.question", vars: { role: String(run.role), run: String(run.run), own, since: sinceText, proposed } },
      facts: { original: own, proposed, quota: `${own} wait (${hold.detail ?? `${hold.pool} quota exhausted`})${resetNote(reset)}; ${details}` },
      replaceOpen: Boolean(fresh),
      options: [...options, ...extra, {
        id: "wait", label: `Wait for ${run.provider}`,
        labelMsg: { key: "kit.decision.handoff.wait.label", vars: { provider: String(run.provider) } },
        effect: `keeps run ${run.run} waiting on ${own} until its quota returns; this card is not asked again`,
        effectMsg: { key: "kit.decision.quotaHandoff.runWait.effect", vars: { run: String(run.run), own } },
      }],
      context: { provider: run.provider, run: run.run, role: run.role, issue, pr, targets: Object.fromEntries(options.map((o, n) => [o.id, targets[n].target])) },
    }, now);
    opened.push(decision.id);
  }
  return opened;
}

// The pinned provider whose pause or quota holds the turns waiting in the binding's inbox, or null (binding.refusal.pinWait).
const pinWaitOf = (b) => refusalOf(b)?.pinWait ?? null;
// The key names the wait episode (`since`), so a later pause of the same provider on the same issue gets its own card.
const issueKeyOf = (issue, wait) => `quota-handoff:issue-${issue}@${wait.provider}:${wait.since}`;

// A bound implementer's turn that waits in the inbox (no run to suspend) because its pinned provider is paused or out of
// quota: the same card on the same timing, once per issue and pinned provider. The card targets the issue (`run` is null).
function openDueBindings(engine, snap, now, resetOf, pauseEndOf) {
  const opened = [];
  const st = engineState(engine);
  const known = allDecisions(st);
  // A suspended implementer run of the issue has its own run card (openDue); a paused target would not take the turn.
  const suspended = new Set(listRuns(st, { state: "suspended" }).filter((r) => r.role === "implementer").map((r) => r.ref?.issue));
  const paused = pausedFilter(engine);
  for (const b of listBindings(st)) {
    const wait = pinWaitOf(b);
    if (!wait || wait.provider !== b.provider || suspended.has(b.issue)) continue;
    const since = Date.parse(wait.since ?? "");
    const reset = resetOf([b.provider]);
    const pauseEnd = pauseEndOf(b.provider);
    const knownEnd = reset !== null && pauseEnd !== null ? Math.max(reset, pauseEnd) : (reset ?? pauseEnd);
    if (!Number.isFinite(since) || !handoffDue(since, knownEnd, now)) continue;
    const targets = handoffTargets(engine, { role: "implementer", provider: b.provider, ref: { issue: b.issue } }, now).filter((t) => t.available && !paused(t.target)).slice(0, 8);
    const fresh = freshOption(engine, paused, b.provider, { since, now });
    if ((!targets.length && !fresh) || !canOpen(known, issueKeyOf(b.issue, wait), fresh)) continue;
    const title = titleOf(snap, b.issue, b.pr);
    const own = `${b.provider}${b.model ? `/${b.model}` : ""}`;
    const { proposed, details, extra } = availability(targets, fresh, b.provider, own);
    const options = targets.map((t, n) => ({
      id: `model-${n + 1}`, label: `Move to ${t.target}`,
      labelMsg: { key: "kit.decision.handoff.move.label", vars: { target: t.target } },
      effect: `moves #${b.issue}'s implementer to ${t.target}: its waiting turn runs there`,
      effectMsg: { key: "kit.decision.quotaHandoff.bindingMove.effect", vars: { issue: b.issue, target: t.target } },
    }));
    const { decision } = requestDecision(st, {
      kind: QUOTA_HANDOFF, key: issueKeyOf(b.issue, wait), target: `issue-${b.issue}`, ref: { issue: b.issue, pr: b.pr ?? null }, run: null, maintainerOnly: true, ...(title ? { title } : {}),
      question: `The implementer turn of #${b.issue} has waited for ${own} since ${wait.since}; ${proposed} has quota now.`,
      questionMsg: { key: "kit.decision.quotaHandoff.binding.question", vars: { issue: b.issue, own, since: String(wait.since), proposed } },
      facts: { original: own, proposed, quota: `${own} wait (${b.refusal.reasons.join("; ")})${resetNote(reset)}${pauseEndNote(pauseEnd)}; ${details}` },
      replaceOpen: Boolean(fresh),
      options: [...options, ...extra, {
        id: "wait", label: `Wait for ${b.provider}`,
        labelMsg: { key: "kit.decision.handoff.wait.label", vars: { provider: String(b.provider) } },
        effect: `keeps the turn waiting on ${own} until it is usable again; this card is not asked again`,
        effectMsg: { key: "kit.decision.quotaHandoff.bindingWait.effect", vars: { own } },
      }],
      context: { issue: b.issue, pr: b.pr ?? null, provider: b.provider, since: wait.since, targets: Object.fromEntries(options.map((o, n) => [o.id, targets[n].target])) },
    }, now);
    opened.push(decision.id);
  }
  return opened;
}

// A Move answer on an issue card: the binding moves like an implementer-handoff answer. Moot when the issue is no longer
// bound, or its turn no longer waits for the provider the card was about (re-pinned, or the turn started meanwhile).
function applyIssueAnswer(engine, d, target, now) {
  const st = engineState(engine);
  const issue = d.context?.issue ?? d.ref?.issue ?? null;
  const b = issue ? readBinding(st, issue) : null;
  if (!b || b.turn || b.provider !== d.context?.provider || pinWaitOf(b)?.provider !== d.context?.provider) {
    markApplied(st, d.id, "ignored:moved", now);
    return null;
  }
  const by = d.answer.by || "maintainer";
  if (d.answer.option === "fresh") {
    clearQuotaRejection(st, b.provider, now);
    freshSession(st, issue, by, now);
    markApplied(st, d.id, "fresh", now);
    return { decision: d.id, issue, to: target };
  }
  moveImplementer({ ...engine, state: st }, issue, target, { by, why: `decision ${d.id}`, pr: d.ref?.pr ?? null }, now);
  markApplied(st, d.id, `repin:${target}`, now);
  return { decision: d.id, issue, to: target };
}

async function applyRunAnswer(engine, d, run, target) {
  const by = d.answer.by || "maintainer";
  const backend = engine.backends?.[run?.backend?.kind] ?? null;
  if (d.answer.option === "fresh") {
    if (run?.state !== "suspended") throw Object.assign(new Error("run left suspended"), { code: "NOT_WAITING" });
    return restartRunFresh(engine, d.run, { by, backend, why: `decision ${d.id}` });
  }
  await handOffRun(engine, d.run, { to: target, by, backend });
  return true;
}

// A `wait` answer on a stale-credentials card: the maintainer takes the error as a real quota wall. The pool rejection the
// stale suspension skipped is recorded now and the mark goes, so the normal quota wait (resumeStep) takes the run.
function applyStaleWait(engine, d, now) {
  const st = engineState(engine);
  const run = readRun(st, d.run);
  const hold = run?.state === "suspended" ? run.suspension : null;
  if (!hold?.staleCredentials) {
    markApplied(st, d.id, "ignored:NOT_WAITING", now);
    return;
  }
  const { staleCredentials, ...rest } = hold;
  // With no stated reset the backoff of the failure has often passed by now: count it again from the answer, or the run
  // would resume at once. `staleWaived` makes the next failure of this wait episode a real wall, never stale again.
  if (!rest.resetsAt) rest.retryAt = now + Math.min(30, 2 ** Math.min((rest.failures ?? 1) - 1, 5)) * 60_000;
  recordQuotaRejection(engine.dir, rest, now);
  const suspension = { ...rest, substate: undefined };
  const queueReason = queueReasonOf({ state: "suspended", provider: run.provider, times: run.times, suspension });
  updateRun(st, run.run, { note: `queued: quota on ${rest.pool}`, suspension, queueReason, staleWaived: rest.since ?? rest.observedAt }, now);
  st.events.append({ kind: "run.stale_credentials_cleared", run: run.run, pool: rest.pool, by: d.answer.by || "maintainer" }, now);
  markApplied(st, d.id, "wait", now);
}

async function applyAnswers(engine, now) {
  const applied = [];
  for (const d of answeredDecisions(engineState(engine)).filter((x) => x.kind === QUOTA_HANDOFF)) {
    if (!authorizedMaintainer(engine, d.answer)) continue; // applyDecision reopens an answer that is not a maintainer's
    if (d.context?.stale && d.answer.option === "wait") {
      applyStaleWait(engine, d, now);
      continue;
    }
    const fresh = d.answer.option === "fresh";
    const target = fresh ? d.context.provider : d.context?.targets?.[d.answer.option];
    if (!target) {
      markApplied(engineState(engine), d.id, d.answer.option.toLowerCase(), now);
      continue;
    }
    if (!d.run) {
      const done = applyIssueAnswer(engine, d, target, now);
      if (done) applied.push(done);
      continue;
    }
    const run = readRun(engineState(engine), d.run);
    // The answer waits while the run's quota probe is settling, and while a resume message may have arrived: moving the
    // run then would free its target while the old agent still works on it.
    if (settling(run) || (run?.state === "suspended" && await deliveryOf(engine, run) !== "none")) continue;
    try {
      if (!await applyRunAnswer(engine, d, run, target)) continue;
      markApplied(engineState(engine), d.id, fresh ? "fresh" : `handoff:${target}`, now);
      applied.push({ decision: d.id, run: d.run, to: target });
    } catch (e) {
      // The run left `suspended` or the target is no longer a provider of the profile: the answer is moot. Any other
      // failure leaves the card answered, and the next tick tries again.
      if (!["NOT_WAITING", "NO_RUN", "NO_TARGET", "SUPERSEDED"].includes(e.code)) {
        // One bad answer must not block the others or the cards that are due.
        engineState(engine).events.append({ kind: "quota-handoff.error", decision: d.id, run: d.run, error: firstLine(e) }, now);
        continue;
      }
      ignore("the quota hand-off answer is moot", e);
      markApplied(engineState(engine), d.id, `ignored:${e.code}`, now);
    }
  }
  return applied;
}

export async function quotaWaitStep(engine, snap, now = engine.now()) {
  if (engine.dryRun) return [];
  const st = engineState(engine);
  const keep = new Set(listRuns(st).filter((r) => r.state === "suspended" || settling(r)).map((r) => r.run));
  dismissDecisions(st, (d) => d.kind === QUOTA_HANDOFF && d.run && !keep.has(d.run), "the run left suspended", now);
  // An issue card stays while its binding still waits on that pinned provider.
  const waiting = new Set(listBindings(st).filter((b) => pinWaitOf(b)).map((b) => issueKeyOf(b.issue, pinWaitOf(b))));
  dismissDecisions(st, (d) => d.kind === QUOTA_HANDOFF && !d.run && !waiting.has(d.key), "the turn no longer waits for its pinned provider", now);
  // An answered card of a run that left suspended is applied as moot below (handOffRun refuses it).
  const applied = await applyAnswers(engine, now);
  const resetOf = quotaResets(engine, now);
  const pauseEndOf = pauseEnds(engine, now);
  const opened = [...await openDue(engine, snap, now, resetOf), ...openDueBindings(engine, snap, now, resetOf, pauseEndOf)];
  return [...applied, ...opened.map((id) => ({ opened: id }))];
}
