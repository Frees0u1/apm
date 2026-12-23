// A run waiting for quota in a mixed profile, and the maintainer's way out of the wait. A suspended run keeps its target
// (the engine never steals it, so no work is done twice when its quota returns). After QUOTA_HANDOFF_AFTER_MS of waiting,
// when another provider of the run's role has quota now, one maintainer-only `quota-handoff` card opens for the run:
// `Move to <provider>` per target (the same as `apm-flow engine handoff <run> --to <provider>`) or `Wait for <provider>`.
//   quotaWaitStep   a tick step, after the asks step. It dismisses the cards of runs that left `suspended`, opens the
//                   cards that are due, and carries out each answered card. Async like askStep: handOffRun is async and
//                   applyDecision (stalled.mjs) is not, so it only refuses an unauthorized answer there.
// A card opens once per run, whatever became of it: a `wait` answer or a second suspension opens no second one.
// A bound implementer's turn that waits in the inbox (no run: nothing suspended) because its pinned provider is paused or
// out of quota gets the same card after the same wait, targeted at the issue and keyed by issue and provider; a `Move`
// answer re-pins the binding like an implementer-handoff answer. The card is dismissed when the turn no longer waits.
import { handOffRun, handoffTargets } from "./control.mjs";
import { allDecisions, answeredDecisions, dismissDecisions, markApplied, requestDecision } from "./decisions.mjs";
import { authorizedMaintainer } from "./asks.mjs";
import { runtimeGates } from "./admit.mjs";
import { parseTarget } from "../providers.mjs";
import { deliveryOf } from "./recovery.mjs";
import { listBindings, moveImplementer, readBinding, refusalOf } from "./implementers.mjs";
import { isActive, listRuns, readRun } from "./runs.mjs";
import { engineState } from "./state/index.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { firstLine } from "../../../shared/helpers.mjs";

export const QUOTA_HANDOFF_AFTER_MS = 2 * 60 * 60 * 1000;
export const QUOTA_HANDOFF = "quota-handoff";
const keyOf = (run) => `quota-handoff:${run}`;

const modelOf = (r) => `${r.provider ?? "unknown"}${r.model ? `/${r.model}` : ""}`;

// A run that was resumed as a quota probe and has not settled yet (running, or ended and not yet collected): it may
// suspend again, so its card and a maintainer's answer wait for the outcome.
const settling = (r) => Boolean(r?.quotaProbe) && (isActive(r) || r.state === "ended");

async function openDue(engine, snap, now) {
  const opened = [];
  const known = new Set(allDecisions(engineState(engine)).map((d) => d.key));
  for (const run of listRuns(engineState(engine), { state: "suspended" })) {
    const hold = run.suspension;
    if (!hold || run.goneAt || known.has(keyOf(run.run))) continue;
    if (await deliveryOf(engine, run) === "delivered") continue; // its agent has the resume message and works
    const since = Date.parse(hold.since ?? hold.observedAt ?? "");
    if (!Number.isFinite(since) || now - since < QUOTA_HANDOFF_AFTER_MS) continue;
    const targets = handoffTargets(engine, run, now).filter((t) => t.available).slice(0, 8);
    if (!targets.length) continue;
    const issue = run.ref?.issue ?? null;
    const pr = run.ref?.pr ?? null;
    const title = (issue ? snap?.issues?.find((i) => i.number === issue)?.title : null) ?? (pr ? snap?.prs?.find((p) => p.number === pr)?.title : null) ?? null;
    const own = modelOf(run);
    const options = targets.map((t, n) => ({
      id: `model-${n + 1}`, label: `Move to ${t.target}`,
      effect: `cancels the waiting ${run.role} run ${run.run} and continues the work on ${t.target}`,
    }));
    const { decision } = requestDecision(engineState(engine), {
      // The target is the run's own: two waiting runs of one issue or PR each keep their card (an open card of the same kind
      // and target is superseded by a newer one).
      kind: QUOTA_HANDOFF, key: keyOf(run.run), target: `run-${run.run}`, ref: { issue, pr }, run: run.run, maintainerOnly: true, ...(title ? { title } : {}),
      question: `The ${run.role} run ${run.run} has waited for ${own} quota since ${hold.since ?? hold.observedAt}; ${targets.map((t) => t.target).join(" or ")} has quota now.`,
      facts: { original: own, proposed: targets.map((t) => t.target).join(" or "), quota: `${own} unavailable (${hold.detail ?? `${hold.pool} quota exhausted`}); ${targets.map((t) => `${t.target} available`).join(", ")}` },
      options: [...options, { id: "wait", label: `Wait for ${run.provider}`, effect: `keeps run ${run.run} waiting on ${own} until its quota returns; this card is not asked again` }],
      context: { run: run.run, role: run.role, issue, pr, targets: Object.fromEntries(options.map((o, n) => [o.id, targets[n].target])) },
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
// quota: the same card after the same wait, once per issue and pinned provider. The card targets the issue (`run` is null).
function openDueBindings(engine, snap, now) {
  const opened = [];
  const st = engineState(engine);
  const known = new Set(allDecisions(st).map((d) => d.key));
  // A suspended implementer run of the issue has its own run card (openDue); a paused target would not take the turn.
  const suspended = new Set(listRuns(st, { state: "suspended" }).filter((r) => r.role === "implementer").map((r) => r.ref?.issue));
  const gates = runtimeGates(engine.store ?? null);
  const paused = (t) => !gates.paused.all && [t, parseTarget(t).provider].some((k) => gates.paused.providers[k] !== undefined);
  for (const b of listBindings(st)) {
    const wait = pinWaitOf(b);
    if (!wait || wait.provider !== b.provider || suspended.has(b.issue) || known.has(issueKeyOf(b.issue, wait))) continue;
    const since = Date.parse(wait.since ?? "");
    if (!Number.isFinite(since) || now - since < QUOTA_HANDOFF_AFTER_MS) continue;
    const targets = handoffTargets(engine, { role: "implementer", provider: b.provider }, now).filter((t) => t.available && !paused(t.target)).slice(0, 8);
    if (!targets.length) continue;
    const title = snap?.issues?.find((i) => i.number === b.issue)?.title ?? null;
    const own = `${b.provider}${b.model ? `/${b.model}` : ""}`;
    const options = targets.map((t, n) => ({
      id: `model-${n + 1}`, label: `Move to ${t.target}`,
      effect: `moves #${b.issue}'s implementer to ${t.target}: its waiting turn runs there`,
    }));
    const { decision } = requestDecision(st, {
      kind: QUOTA_HANDOFF, key: issueKeyOf(b.issue, wait), target: `issue-${b.issue}`, ref: { issue: b.issue, pr: b.pr ?? null }, run: null, maintainerOnly: true, ...(title ? { title } : {}),
      question: `The implementer turn of #${b.issue} has waited for ${own} since ${wait.since}; ${targets.map((t) => t.target).join(" or ")} has quota now.`,
      facts: { original: own, proposed: targets.map((t) => t.target).join(" or "), quota: `${own} unavailable (${b.refusal.reasons.join("; ")}); ${targets.map((t) => `${t.target} available`).join(", ")}` },
      options: [...options, { id: "wait", label: `Wait for ${b.provider}`, effect: `keeps the turn waiting on ${own} until it is usable again; this card is not asked again` }],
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
  moveImplementer({ ...engine, state: st }, issue, target, { by, why: `decision ${d.id}`, pr: d.ref?.pr ?? null }, now);
  markApplied(st, d.id, `repin:${target}`, now);
  return { decision: d.id, issue, to: target };
}

async function applyAnswers(engine, now) {
  const applied = [];
  for (const d of answeredDecisions(engineState(engine)).filter((x) => x.kind === QUOTA_HANDOFF)) {
    if (!authorizedMaintainer(engine, d.answer)) continue; // applyDecision reopens an answer that is not a maintainer's
    const target = d.context?.targets?.[d.answer.option];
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
      await handOffRun(engine, d.run, { to: target, by: d.answer.by || "maintainer", backend: engine.backends?.[run?.backend?.kind] ?? null });
      markApplied(engineState(engine), d.id, `handoff:${target}`, now);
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
  const opened = [...await openDue(engine, snap, now), ...openDueBindings(engine, snap, now)];
  return [...applied, ...opened.map((id) => ({ opened: id }))];
}
