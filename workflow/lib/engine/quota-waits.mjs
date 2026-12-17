// A run waiting for quota in a mixed profile, and the maintainer's way out of the wait. A suspended run keeps its target
// (the engine never steals it, so no work is done twice when its quota returns). After QUOTA_HANDOFF_AFTER_MS of waiting,
// when another provider of the run's role has quota now, one maintainer-only `quota-handoff` card opens for the run:
// `Move to <provider>` per target (the same as `apm-flow engine handoff <run> --to <provider>`) or `Wait for <provider>`.
//   quotaWaitStep   a tick step, after the asks step. It dismisses the cards of runs that left `suspended`, opens the
//                   cards that are due, and carries out each answered card. Async like askStep: handOffRun is async and
//                   applyDecision (stalled.mjs) is not, so it only refuses an unauthorized answer there.
// A card opens once per run, whatever became of it: a `wait` answer or a second suspension opens no second one.
import { handOffRun, handoffTargets } from "./control.mjs";
import { allDecisions, answeredDecisions, dismissDecisions, markApplied, requestDecision } from "./decisions.mjs";
import { authorizedMaintainer } from "./asks.mjs";
import { listRuns } from "./runs.mjs";
import { engineState } from "./state/index.mjs";
import { ignore } from "../../../shared/ignore.mjs";

export const QUOTA_HANDOFF_AFTER_MS = 2 * 60 * 60 * 1000;
export const QUOTA_HANDOFF = "quota-handoff";
const keyOf = (run) => `quota-handoff:${run}`;

const modelOf = (r) => `${r.provider ?? "unknown"}${r.model ? `/${r.model}` : ""}`;

function openDue(engine, snap, now) {
  const opened = [];
  const known = new Set(allDecisions(engineState(engine)).map((d) => d.key));
  for (const run of listRuns(engineState(engine), { state: "suspended" })) {
    const hold = run.suspension;
    if (!hold || run.goneAt || known.has(keyOf(run.run))) continue;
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
      kind: QUOTA_HANDOFF, key: keyOf(run.run), ref: { issue, pr }, run: run.run, maintainerOnly: true, ...(title ? { title } : {}),
      question: `The ${run.role} run ${run.run} has waited for ${own} quota since ${hold.since ?? hold.observedAt}; ${targets.map((t) => t.target).join(" or ")} has quota now.`,
      facts: { original: own, proposed: targets.map((t) => t.target).join(" or "), quota: `${own} unavailable (${hold.detail ?? `${hold.pool} quota exhausted`}); ${targets.map((t) => `${t.target} available`).join(", ")}` },
      options: [...options, { id: "wait", label: `Wait for ${run.provider}`, effect: `keeps run ${run.run} waiting on ${own} until its quota returns; this card is not asked again` }],
      context: { run: run.run, role: run.role, issue, pr, targets: Object.fromEntries(options.map((o, n) => [o.id, targets[n].target])) },
    }, now);
    opened.push(decision.id);
  }
  return opened;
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
    try {
      await handOffRun(engine, d.run, { to: target, by: d.answer.by || "maintainer" });
      markApplied(engineState(engine), d.id, `handoff:${target}`, now);
      applied.push({ decision: d.id, run: d.run, to: target });
    } catch (e) {
      // The run left `suspended` or the target is no longer a provider of the profile: the answer is moot. Any other
      // failure leaves the card answered, and the next tick tries again.
      if (!["NOT_WAITING", "NO_RUN", "NO_TARGET"].includes(e.code)) throw e;
      ignore("the quota hand-off answer is moot", e);
      markApplied(engineState(engine), d.id, `ignored:${e.code}`, now);
    }
  }
  return applied;
}

export async function quotaWaitStep(engine, snap, now = engine.now()) {
  if (engine.dryRun) return [];
  const st = engineState(engine);
  const suspended = new Set(listRuns(st, { state: "suspended" }).map((r) => r.run));
  dismissDecisions(st, (d) => d.kind === QUOTA_HANDOFF && !suspended.has(d.run), "the run left suspended", now);
  // An answered card of a run that left suspended is applied as moot below (handOffRun refuses it).
  const applied = await applyAnswers(engine, now);
  const opened = openDue(engine, snap, now);
  return [...applied, ...opened.map((id) => ({ opened: id }))];
}
