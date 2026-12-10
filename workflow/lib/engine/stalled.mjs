// The two decisions (docs/architecture-v3 section 10), opened from the stall facts (stalls.mjs) and applied by route():
//   stalled              every recorded stall: `retry` (the same implementer, or a fresh run of the same role) or
//                        `hold` (a runtime hold on the target). The overseer or the maintainer answers it.
//   implementer-handoff  a stall that only a model change can end (the pinned provider is gone, or its quota wait
//                        passed `quota.handoffAfter`): move the issue to another model, or wait. Maintainer-only; the
//                        overseer may recommend an option.
// One decision per stall (its key names the stall and when it was recorded); a stall that is lifted or whose work closed
// dismisses its open decision. Each decision states the original model, the proposed one, quota now and what every
// option does. A run that stalled gets a note pointing at the decision, nothing more.
import { roleProviders } from "../providers.mjs";
import { allDecisions, dismissDecisions, markApplied, requestDecision } from "./decisions.mjs";
import { postEvent, readBinding, repinBinding, requeueTurn, unstallBinding } from "./implementers.mjs";
import { retryMerge } from "./merge.mjs";
import { recoveryProviderStatus } from "./recovery.mjs";
import { retryReviewers } from "./reviews.mjs";
import { readRun, transition, updateRun } from "./runs.mjs";
import { clearStall, readStalls } from "./stalls.mjs";

// What a stall is about: its issue (an implementer, an orphan, a planner) or its PR (a reviewer, a merge, a verifier).
const onIssue = (s) => Boolean(s.issue) && (["implementer", "orphan", "planner"].includes(s.kind) || s.role === "implementer" || !s.pr);
const where = (s) => (onIssue(s) ? `#${s.issue}` : `PR #${s.pr}`);
const targetOf = (s) => (onIssue(s) ? `issue-${s.issue}` : `pr-${s.pr}`);
const refOf = (s) => ({ issue: s.issue ?? null, pr: s.pr ?? null });
const modelOf = (provider, model) => (provider ? `${provider}${model ? `/${model}` : ""}` : null);
const stallDecisionKey = (s) => `stall:${s.key}@${s.at}`;

// "claude available" or "claude unavailable (quota exhausted ...)", from the same provider status admission uses.
export function quotaNow(engine, targets, now = engine.now()) {
  const status = recoveryProviderStatus(engine, now);
  return targets.filter(Boolean).map((t) => {
    const s = status(t, { startWork: false }) ?? { available: true };
    return s.available ? `${t} available` : `${t} unavailable (${s.detail ?? "no quota"})`;
  }).join(", ") || null;
}

// The stalled decision's retry option, by stall kind.
function retryOption(s, original) {
  switch (s.kind) {
    case "implementer":
      return { label: "Retry the same implementer", effect: `the stall is lifted, the turn budgets start over and #${s.issue}'s bound session${original ? ` on ${original}` : ""} takes the next turn (a session that is gone is replaced on the same model automatically)` };
    case "reviewer":
      return { label: "Retry the missing reviewers", effect: `every missing reviewer of PR #${s.pr} starts again with two more attempts on the profile's reviewer providers; the verifier still waits for them` };
    case "merge":
      return { label: "Retry the merge", effect: `the merge back-off starts over and the engine merges PR #${s.pr} on its next tick if the merge gate still passes` };
    case "orphan":
      return { label: "Start the implementer", effect: `#${s.issue} gets an implementer turn on the profile's implementer model, which reads the issue's state on GitHub` };
    default: {
      const role = s.retry?.job?.role ?? s.kind;
      return { label: `Run the ${role} again`, effect: `${s.retry?.cancelRun ? `the suspended run ${s.retry.cancelRun} is cancelled and ` : ""}a fresh ${role} run for ${where(s)} starts once admission allows it, on the first provider of the profile with quota` };
    }
  }
}

// Opens the decision every stall lacks, dismisses decisions whose stall is gone, and clears stalls whose work closed
// (snapshot) or whose quota wait ended. Returns the ids opened.
export function openStallDecisions(engine, snap = null, now = engine.now()) {
  const dir = engine.dir;
  for (const s of readStalls(dir)) {
    const closed = snap && s.kind !== "implementer" && (s.pr ? !snap.prs.some((p) => p.number === s.pr) : s.issue ? !snap.issues.some((i) => i.number === s.issue) : false);
    const waitOver = s.kind === "quota" && readRun(dir, s.run)?.state !== "suspended";
    if (closed || waitOver) clearStall(dir, s.key, now, closed ? "the work closed" : "the quota wait ended");
  }
  const stalls = readStalls(dir);
  const live = new Set(stalls.map(stallDecisionKey));
  dismissDecisions(dir, (d) => d.key?.startsWith("stall:") && !live.has(d.key), "the stall was lifted", now);
  const known = new Set(allDecisions(dir).map((d) => d.key));
  const opened = [];
  for (const s of stalls) {
    const key = stallDecisionKey(s);
    if (known.has(key)) continue;
    const d = s.ask === "implementer-handoff" ? handoffDecision(engine, s, now) : stalledDecision(engine, s, now);
    if (!d) continue;
    opened.push(d.id);
    if (s.run && readRun(dir, s.run)) updateRun(dir, s.run, { note: `stalled: decision ${d.id}` }, now);
  }
  return opened;
}

function stalledDecision(engine, s, now) {
  const original = modelOf(s.provider, s.model);
  const retry = retryOption(s, original);
  const proposed = s.kind === "merge" ? null : s.kind === "implementer" ? original : "the profile's choice when the run starts";
  return requestDecision(engine.dir, {
    kind: "stalled", key: stallDecisionKey(s), target: targetOf(s), ref: refOf(s), run: s.run ?? null,
    question: `${where(s)} stalled: ${s.reason}.`,
    facts: { original, proposed, quota: s.provider ? quotaNow(engine, [s.provider], now) : "not involved" },
    options: [
      { id: "retry", ...retry },
      { id: "hold", label: `Hold ${where(s)}`, effect: `${where(s)} gets a runtime hold, so the engine starts nothing on it until the maintainer releases it (apm-flow hold release); the stall stays recorded` },
    ],
    context: { stall: s.key, at: s.at, kind: s.kind },
  }, now).decision;
}

// A model change for the issue's implementer: one option per other implementer provider the profile allows, and wait.
export function handoffDecision(engine, s, now = engine.now()) {
  const b = readBinding(engine.dir, s.issue);
  const pinned = b?.provider ?? s.provider;
  const all = roleProviders(engine.config, "implementer").filter((t) => t !== pinned).slice(0, 8);
  if (!all.length) return stalledDecision(engine, s, now);
  const original = modelOf(pinned, b?.model ?? s.model);
  const options = all.map((t, n) => ({
    id: `model-${n + 1}`, label: `Move #${s.issue} to ${t}`,
    effect: `#${s.issue} is pinned to ${t}; its next turn goes to a session on ${t} that carries the old conversation where the backend can fork it, else reads the issue's state on GitHub`,
  }));
  return requestDecision(engine.dir, {
    kind: "implementer-handoff", key: stallDecisionKey(s), target: `issue-${s.issue}`, ref: { issue: s.issue, pr: s.pr ?? b?.pr ?? null }, run: s.run ?? null,
    maintainerOnly: true,
    question: `#${s.issue} is pinned to ${original ?? pinned}, and ${s.reason}.`,
    facts: { original, proposed: all.join(" or "), quota: quotaNow(engine, [pinned, ...all], now) },
    options: [...options, {
      id: "wait", label: `Keep ${pinned} and wait`,
      effect: s.kind === "quota" ? `nothing changes: the turn resumes by itself on ${pinned} when its quota returns` : `nothing changes: #${s.issue} stays on ${pinned} and stalled until the maintainer comments`,
    }],
    context: { stall: s.key, at: s.at, kind: s.kind, issue: s.issue, targets: Object.fromEntries(options.map((o, n) => [o.id, all[n]])) },
  }, now).decision;
}

// Applies an answered decision (route()). Returns the jobs it queues. `authorized` says whether a maintainer answered.
export function applyDecision(engine, d, { authorized, now = engine.now() }) {
  const dir = engine.dir;
  const opt = d.answer.option.toLowerCase();
  const by = d.answer.by || "maintainer";
  const stall = readStalls(dir).find((s) => s.key === d.context?.stall && s.at === d.context?.at) ?? null;
  const done = (what, jobs = []) => {
    markApplied(dir, d.id, what, now);
    return jobs;
  };
  if (d.kind === "implementer-handoff") {
    if (!authorized) return done("rejected-unauthorized");
    const issue = d.context?.issue ?? d.ref?.issue ?? null;
    const target = d.context?.targets?.[d.answer.option];
    if (!target) return done(opt);
    const b = readBinding(dir, issue);
    if (!b) return done("ignored-unbound");
    // A turn waiting on quota gives way: its events go back to the inbox for the session on the new model.
    const turn = b.turn ? readRun(dir, b.turn.run) : null;
    if (turn?.state === "suspended") {
      transition(dir, turn.run, "cancelled", { note: `moved to ${target}: decision ${d.id}`, routed: { at: new Date(now).toISOString(), next: "retry", by } }, now);
      requeueTurn(dir, turn, `moved to ${target} by ${by}`, now);
    }
    if (stall) clearStall(dir, stall.key, now, `moved to ${target} by ${by}`);
    repinBinding(dir, issue, { provider: target }, by, now);
    postEvent(dir, issue, {
      key: `decision:${d.id}`, kind: d.ref?.pr ? "revise" : "implement", source: "maintainer", pr: d.ref?.pr ?? null,
      text: `The maintainer moved #${issue} to ${target}: continue the work from its current GitHub state.`,
    }, now);
    return done(`repin:${target}`);
  }
  if (d.kind !== "stalled") return done("ignored");
  if (!stall) return done("ignored-lifted");
  if (opt === "hold") {
    engine.store?.addRuntime?.({ kind: "hold", ...(onIssue(stall) ? { issue: stall.issue } : { pr: stall.pr }), by, reason: `stall hold (decision ${d.id})` });
    return done("hold");
  }
  if (opt !== "retry") return done("ignored");
  switch (stall.kind) {
    case "implementer":
      unstallBinding(dir, stall.issue, by, now);
      postEvent(dir, stall.issue, {
        key: `decision:${d.id}`, kind: stall.pr ? "revise" : "implement", source: "engine", pr: stall.pr ?? null,
        text: `Retry after the stall (${stall.reason}), decided by ${by}: continue the work on #${stall.issue} from its current GitHub state.`,
      }, now);
      return done("retry");
    case "reviewer":
      retryReviewers(dir, stall.pr, by, now);
      return done("retry");
    case "merge":
      retryMerge(dir, stall.pr, by, now);
      return done("retry");
    case "orphan":
      clearStall(dir, stall.key, now, `retry by ${by}`);
      postEvent(dir, stall.issue, {
        key: `decision:${d.id}`, kind: stall.pr ? "revise" : "implement", source: "engine", pr: stall.pr ?? null,
        text: `Issue #${stall.issue} was Working on GitHub with no agent on it; ${by} asked to go on: continue it from its current GitHub state.`,
      }, now);
      return done("retry");
    default: {
      const cancel = stall.retry?.cancelRun ? readRun(dir, stall.retry.cancelRun) : null;
      if (cancel?.state === "suspended") transition(dir, cancel.run, "cancelled", { note: `replaced by a fresh run: decision ${d.id}`, routed: { at: new Date(now).toISOString(), next: "retry", by } }, now);
      clearStall(dir, stall.key, now, `retry by ${by}`);
      return done("retry", stall.retry?.job ? [{ ...stall.retry.job, cause: d.id }] : []);
    }
  }
}
