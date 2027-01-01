// The implementer binding (docs/architecture-v3 section 5): one implementer session per issue, the single writer of
// its code from the first turn until the issue is merged or closed. Every follow-up (a verifier fail, a red CI, a
// maintainer comment, a merge failure, reviewer findings) is an event in the issue's inbox; the engine sends the inbox
// to the bound session as one turn at a time. A turn is one run in the registry (runs.mjs) on the bound agent.
//
//   implementers/<issue>.json
//   { v: 1, issue, pr,
//     agent: { kind, agentId, sessionKey, workspaceId?, external?, run, provider, model } | null   the bound session (null
//                                                                  until the first turn starts) and the model it runs on;
//                                                                  external: true = APM did not create it, so it is never
//                                                                  archived (a stop only cancels its turn; stop.mjs)
//     provider, model, thinking                                    pinned when the session is first created
//     worktree, worktreeKey, since, lastHandoverHead, handoverPending, handovers,
//     inbox: [event], turn: { run, kind, head, events, previousHandoverHead, at } | null,
//     counts: { turns, syncMain, ciFix: { <head>: n }, recoveries },
//     paused: { by, at, reason } | null (work.mjs: no turn is sent, no slot taken, no recovery counted),
//     wait: { signal: SIGNALS, target, since, by, why } | null (subscription.mjs; waits.mjs: no turn is
//                                                                  sent and no slot taken until it holds or a maintainer writes),
//     stall: { reason, at } | null, split: { at } | null, seen: [event key], history: [{ at, what, ... }] }
//
// event = { key, kind (TURN_KINDS), head (the PR head it is about, or null: never stale), source, text, at }
//
// Rules: one turn at a time (an event arriving while a turn runs waits for the next turn, merged with the others); an
// event about a head that is no longer the PR's head is dropped; the model is pinned (work on a provider the profile
// drops waits: admit.mjs providerEnabled; other profile changes affect new issues only); every loop is bounded
// (LIMITS): past a budget the binding stalls, a recorded fact (stalls.mjs) that the maintainer's next comment lifts.
import { shortSha } from "../../../shared/helpers.mjs";
import { canRunBrowser } from "../providers/index.mjs";
import { clearStall, recordStall } from "./stalls.mjs";
import { rulesAssignment } from "../handover-experiment.mjs";
import { ACTIVE_STATES, listRuns, readRun, transition, updateRun } from "./runs.mjs";
import { stateOf } from "./state/index.mjs";
import { SIGNALS, checkedSubscription, subscriptionOf } from "./subscription.mjs";

export const TURN_KINDS = ["implement", "review-fix", "revise", "ci-fix", "sync-main"];
// Events that describe a single PR head and still go stale if the PR moves to another head during a requeued turn.
const HEAD_BOUND_KINDS = new Set(["ci-fix", "sync-main"]);
// A merged turn takes the kind of its most urgent event.
const PRIORITY = ["sync-main", "ci-fix", "revise", "review-fix", "implement"];
// Bounded loops (section 11.6): CI fixes per head, merge syncs, turns per issue, and automatic recoveries in a row (a
// turn whose session was lost or could not start is sent again). Verifier fails in a row are bounded by a decision card
// (verifier-loop.mjs), not by a budget here.
export const LIMITS = { turns: 15, ciFixPerHead: 3, syncMain: 3, recoveries: 2 };
const SEEN_MAX = 200;
const HISTORY_MAX = 100;

export const stallKey = (issue) => `implementer:${issue}`;

export const readBinding = (state, issue) => (issue ? state.bindings.get(issue) : null);
export const listBindings = (state) => state.bindings.list().filter((b) => b.v === 1 && b.issue).sort((a, b) => a.issue - b.issue);

// The active queue of bindings, which dispatch.maxOpenIssues counts. A binding waits, and takes no slot, while
// it is stalled, while its turn is suspended for quota, or while it has no turn and nothing in its inbox after a turn
// that ended needing the maintainer or failing (or it never ran one in this engine). It is active again as soon as
// it has work: an inbox event (the maintainer's reply) or a turn that starts. A standby session after a handover
// (awaiting approval, verification or CI) stays active.
const WAIT_OUTCOMES = ["needs-user", "failed", "lost", "no_report", "cancelled", "missing"];
export function bindingWaits(b, runState = () => null, runSuspended = () => false) {
  if (b.stall || b.paused || b.wait || b.userWaitSuspended) return true;
  if (b.turn) return runState(b.turn.run) === "suspended" || Boolean(runSuspended(b.turn.run));
  if (b.inbox?.length) return false;
  const last = [...(b.history || [])].reverse().find((h) => h.what === "turn.end");
  return !last || WAIT_OUTCOMES.includes(last.outcome);
}
// The issues whose binding is in the active queue. runs: the run registry (listRuns).
export function activeBindings(state, runs = []) {
  const runStates = new Map(runs.map((r) => [r.run, r.state]));
  const runSuspended = new Map(runs.map((r) => [r.run, Boolean(r.userWaitSuspended)]));
  return listBindings(state).filter((b) => !bindingWaits(b, (run) => runStates.get(run) ?? null, (run) => runSuspended.get(run) ?? false));
}

const emptyCounts = () => ({ turns: 0, syncMain: 0, ciFix: {}, recoveries: 0, unpushedResumes: 0 });
export const newBinding = (issue, now = Date.now()) => ({
  v: 1, issue, pr: null, agent: null, provider: null, model: null, thinking: null, worktree: null, worktreeKey: null,
  since: new Date(now).toISOString(), lastHandoverHead: null, handovers: 0,
  inbox: [], turn: null, counts: emptyCounts(), stall: null, seen: [], history: [],
});

// Edits a binding under its mutex: fn(binding) returns the next binding, or null to write nothing. A missing binding is
// created only when fn returns one. Returns the binding as stored.
export function editBinding(state, issue, fn, now = Date.now()) {
  // The interface writes nothing for `undefined`; this function's `null` means the same. An empty inbox, a stall, a pause or a wait ends a refusal:
  // lifting one later must not bring the old reason back.
  return state.bindings.update(issue, (cur) => {
    const next = fn(structuredClone(cur ?? newBinding(issue, now)), cur);
    if (next && (!next.inbox?.length || next.stall || next.paused || next.wait)) delete next.refusal;
    return next ?? undefined;
  });
}

// Why admission did not send the binding's waiting events: `refusal` { kind, reasons, reasonFacts, selfClearing, at }, written by
// dispatchTurns only when the reasons change, removed when a turn begins or the inbox empties (editBinding).
// `pinWait`: the pinned provider whose own pause or quota refused the turn. Its `since` survives a change of the reasons'
// words (a pause's `until`), so the wait the quota-handoff card times is not restarted; it ends with the refusal.
export function setRefusal(state, issue, { kind, reasons, reasonFacts, selfClearing, pinWait = null }, now = Date.now()) {
  return editBinding(state, issue, (b, cur) => {
    const hasFacts = Array.isArray(reasonFacts);
    const facts = hasFacts ? reasonFacts : undefined;
    const next = { kind, reasons, ...(hasFacts ? { reasonFacts: facts } : {}), selfClearing: Boolean(selfClearing) };
    const old = cur?.refusal;
    const same = (old?.pinWait?.provider ?? null) === pinWait;
    const oldFacts = Array.isArray(old?.reasonFacts) ? old.reasonFacts : undefined;
    if (!cur || (old && same && old.kind === kind && old.selfClearing === next.selfClearing && JSON.stringify(old.reasons) === JSON.stringify(reasons) && JSON.stringify(oldFacts) === JSON.stringify(facts))) return null;
    const at = new Date(now).toISOString();
    b.refusal = { ...next, at, ...(pinWait ? { pinWait: { provider: pinWait, since: same ? old.pinWait.since : at } } : {}) };
    return b;
  }, now);
}
export function clearRefusal(state, issue, now = Date.now()) {
  return editBinding(state, issue, (b, cur) => { if (!cur?.refusal) return null; delete b.refusal; return b; }, now);
}
// The refusal that explains a binding's waiting events now, or null: not while a turn runs or the binding is stalled,
// paused or waiting, where another cause comes first and an old reason would mislead.
export const refusalOf = (b) => (b?.inbox?.length && !b.turn && !b.stall && !b.paused && !b.wait && b.refusal?.reasons?.length ? b.refusal : null);
// `not sent: <reasons>[; resumes by itself]`, or null.
export function refusalText(b) {
  const r = refusalOf(b);
  return r ? `not sent: ${r.reasons.join("; ")}${r.selfClearing ? "; resumes by itself" : ""}` : null;
}
// Structured inbox facts for the In flight wire: { count, kinds, refusal }.
// kinds lists each inbox event kind once, in inbox order. refusal is the first structured
// admission fact of the binding refusal, or null.
export function inboxFactsOf(b) {
  if (!b?.inbox?.length) return null;
  const kinds = [...new Set(b.inbox.map((e) => e.kind).filter(Boolean))];
  const r = refusalOf(b);
  const facts = r?.reasonFacts ?? r?.reasons?.map(() => null) ?? [];
  const refusal = facts.length ? (facts[0] ?? null) : null;
  return { count: b.inbox.length, kinds, refusal };
}
// One queued-list entry for each binding whose events wait refused (shape of normalizeQueued in cli.mjs).
export const refusedEntries = (bindings) => bindings.filter((b) => refusalOf(b)).map((b) => ({
  role: "implementer", phase: b.refusal.kind ?? null, issue: b.issue, pr: b.pr ?? null, attempt: 1, at: b.refusal.at ?? null, reasons: b.refusal.reasons, ...(Array.isArray(b.refusal.reasonFacts) ? { reasonFacts: b.refusal.reasonFacts } : {}), selfClearing: b.refusal.selfClearing,
}));

// The text of a sync-main event (a conflict, or a refused merge): `cause` says why, then the one instruction both share.
// The handover lines repeat apm-work-issue steps 7 and 8 for a merge head, because verifiers often fail a sync for them.
export function syncMainText(cause, base) {
  return [
    cause,
    "",
    `Bring the branch up to date with ${base || "the default branch"}: merge it in and resolve any conflict. Never rebase or force-push.`,
    "Before you hand back awaiting-approval, complete the merge handover (apm-work-issue steps 7 and 8):",
    "- Self-review: add an entry whose range ends at the merge head. Run `git show --remerge-diff <merge commit>` and state its result. Count only the conflict resolution of the merge, not the code it brings in.",
    "- Tests: run the full suite on the merge head. Make the local test record name that head.",
    "- Verification: make the Verification artifacts (for example an engine trace or screenshots) cover that head, or state why they do not apply.",
    "A merge alone does not build an accepted design. If the accepted design of this PR is not built yet, build it in this turn. Or state the reason for design-only: a `Design-only reason:` line in the PR body and the same reason in your report.",
    "Then push, and hand back awaiting-approval only after that: the new head is verified and approved anew.",
  ].join("\n");
}

// The text of the event that the accept of a design draft makes (a maintainer signal that starts an implement turn on a PR).
export const acceptText = (pr) => [
  `The maintainer accepted the design on PR #${pr}.`,
  `Also address every open maintainer comment on PR #${pr}.`,
  "Build the accepted design on this same PR. This is the default.",
  "A merge with the default branch, or a fix of a conflict, is not the build.",
  "Hand back design-only (`Refs #<n>`) only for a stated reason, for example a build too large for one PR that needs a split. Put a `Design-only reason:` line in the PR body and give the same reason in your report.",
].join("\n");

const remember = (b, what, now, extra = {}) => {
  b.history = [...(b.history || []), { at: new Date(now).toISOString(), what, ...extra }].slice(-HISTORY_MAX);
};

const PREVIEW_MAX = 120;
// The first line-collapsed PREVIEW_MAX characters of a relayed text.
const previewOf = (text) => {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > PREVIEW_MAX ? `${s.slice(0, PREVIEW_MAX - 1)}…` : s;
};

// Adds an event to the issue's inbox (creating the binding when the issue has none yet). An event already waiting or
// already handled (same key) is not added twice. A maintainer's event lifts a stall and starts the budgets over: the
// maintainer has handled it. Returns { added, binding }.
export function postEvent(state, issue, event, now = Date.now()) {
  let added = false;
  const binding = editBinding(state, issue, (b) => {
    const key = event.key ?? `${event.kind}:${event.head ?? "-"}:${now}`;
    if (b.inbox.some((e) => e.key === key) || (b.seen || []).includes(key) || b.turn?.events?.some((e) => e.key === key)) return null;
    if (!TURN_KINDS.includes(event.kind)) throw new Error(`implementer event kind is one of ${TURN_KINDS.join(", ")}`);
    added = true;
    b.inbox.push({ key, kind: event.kind, head: event.head ?? null, source: event.source ?? "engine", text: event.text ?? "", at: new Date(now).toISOString(), ...(event.pr != null ? { pr: event.pr } : {}), ...(event.reason ? { reason: event.reason } : {}), ...(event.relayed ? { relayed: true, relayedBy: event.relayedBy ?? null, origin: event.origin ?? null } : {}) });
    if (event.pr && !b.pr) b.pr = event.pr;
    if (event.source === "maintainer" && b.stall) {
      remember(b, "unstall", now, { by: "maintainer", reason: b.stall.reason });
      b.stall = null;
      b.counts = emptyCounts();
      clearStall(state, stallKey(issue), now, "maintainer event");
    }
    if (event.source === "maintainer" && b.wait) {
      remember(b, "wait.cleared", now, { by: "maintainer", signal: subscriptionOf(b.wait)?.signal ?? null });
      b.wait = null;
    }
    return b;
  }, now);
  // A relayed instruction also leaves a short preview in the log: the inbox entry is gone once its turn starts.
  const relayed = event.relayed ? { relayed: true, relayedBy: event.relayedBy ?? null, origin: event.origin ?? null, preview: previewOf(event.text) } : {};
  if (added) state.events.append({ kind: "implementer.event", issue, event: event.kind, key: binding.inbox.at(-1)?.key ?? null, source: event.source ?? "engine", head: event.head ?? null, pr: event.pr ?? null, ...(event.reason ? { reason: event.reason } : {}), ...relayed }, now);
  return { added, binding };
}

export { SIGNALS, subscriptionOf };
export const WAIT_KINDS = SIGNALS;

// Records that the binding waits on a subscription `wait` ({ signal, target, by, why }, or the old { on, issue?, pr?, by,
// why }): no turn is sent until it holds (waits.mjs) or a maintainer's event clears it. Returns the binding, or null when
// the issue has none.
export function setWait(state, issue, wait, now = Date.now()) {
  const sub = checkedSubscription(wait);
  const b = editBinding(state, issue, (b, cur) => {
    if (!cur) return null;
    b.wait = { signal: sub.signal, target: sub.target, since: new Date(now).toISOString(), by: wait.by ?? "engine", why: wait.why ?? "" };
    remember(b, "wait", now, { signal: sub.signal, target: sub.target, by: b.wait.by, ...(wait.decision ? { decision: wait.decision } : {}) });
    return b;
  }, now);
  if (b?.wait) state.events.append({ kind: "implementer.wait", issue, signal: sub.signal, target: sub.target, by: b.wait.by }, now);
  return b;
}

// Ends the wait recorded at `since` and queues its resume `event` in one edit, so a crash cannot lose the resume and a
// wait that changed meanwhile (cleared by a maintainer, set again) is left alone. Returns true when it resumed.
export function resumeWait(state, issue, since, event, now = Date.now()) {
  let resumed = false;
  let sub = null;
  editBinding(state, issue, (b, cur) => {
    if (!cur?.wait || cur.wait.since !== since) return null;
    resumed = true;
    sub = subscriptionOf(b.wait);
    remember(b, "wait.cleared", now, { by: "engine", signal: sub?.signal ?? null });
    b.wait = null;
    if (!b.inbox.some((e) => e.key === event.key) && !(b.seen || []).includes(event.key)) b.inbox.push({ head: null, source: "engine", ...event, at: new Date(now).toISOString() });
    if (event.pr && !b.pr) b.pr = event.pr;
    return b;
  }, now);
  if (resumed) state.events.append({ kind: "implementer.wait.cleared", issue, signal: sub?.signal ?? null, target: sub?.target ?? null, by: "engine", key: event.key }, now);
  return resumed;
}

// Clears the binding's wait. Returns the wait that was cleared, or null when there was none.
export function clearWait(state, issue, by, now = Date.now()) {
  let cleared = null;
  editBinding(state, issue, (b, cur) => {
    if (!cur?.wait) return null;
    cleared = cur.wait;
    b.wait = null;
    remember(b, "wait.cleared", now, { by, signal: subscriptionOf(cleared)?.signal ?? null });
    return b;
  }, now);
  if (cleared) state.events.append({ kind: "implementer.wait.cleared", issue, signal: subscriptionOf(cleared)?.signal ?? null, by }, now);
  return cleared;
}

// The source an implementer job's cause names: a maintainer signal or local start, an agent's start, or the engine.
export const sourceOf = (job) => {
  if (job.source) return job.source;
  const cause = String(job.cause ?? "");
  if (cause.startsWith("start:agent:")) return "agent";
  return cause.startsWith("signal:") || cause.startsWith("start") ? "maintainer" : "engine";
};

// An implementer job made by routing, a maintainer signal or `apm-flow start` as an inbox event.
export function eventFromJob(job) {
  const kind = TURN_KINDS.includes(job.phase) ? job.phase : job.pr ? "revise" : "implement";
  const source = sourceOf(job);
  const accepted = kind === "implement" && job.pr && source === "maintainer" && String(job.cause ?? "").startsWith("signal:");
  const plain = source === "maintainer"
    ? (job.pr ? `The maintainer commented on PR #${job.pr}: address every open maintainer comment.` : `The maintainer answered on issue #${job.issue}: continue with that answer.`)
    : `${kind} requested by ${job.cause ?? "the engine"}.`;
  const text = job.text ?? (accepted ? acceptText(job.pr) : plain);
  return { key: job.cause ? `${kind}:${job.cause}` : null, kind, head: job.head ?? null, source, text, pr: job.pr ?? null };
}

// The next turn from a binding's inbox against the PR's current head: { events, stale, kind } (events empty: nothing to
// send). An event about another head is stale and dropped.
export function planTurn(b, head) {
  const stale = b.inbox.filter((e) => e.head && head && e.head !== head);
  const events = b.inbox.filter((e) => !stale.includes(e));
  const kind = PRIORITY.find((k) => events.some((e) => e.kind === k)) ?? null;
  return { events, stale, kind };
}

// The budget a turn would overrun, or null (LIMITS).
export function overBudget(b, { events, head }) {
  const c = { ...emptyCounts(), ...(b.counts || {}) };
  if (c.turns + 1 > LIMITS.turns) return `turn budget spent (${LIMITS.turns} turns on this issue)`;
  if (events.some((e) => e.kind === "ci-fix") && (c.ciFix[head ?? "-"] ?? 0) + 1 > LIMITS.ciFixPerHead) return `CI fix budget spent (${LIMITS.ciFixPerHead} fixes for head ${shortSha(head, 12)})`;
  if (events.some((e) => e.kind === "sync-main") && c.syncMain + 1 > LIMITS.syncMain) return `merge sync budget spent (${LIMITS.syncMain} syncs with the default branch)`;
  return null;
}

// Drops stale events from the inbox (they are remembered as seen, so a repeated signal does not bring them back).
export function dropStale(state, issue, keys, now = Date.now()) {
  if (!keys.length) return null;
  state.events.append({ kind: "implementer.drop", issue, keys }, now);
  return editBinding(state, issue, (b) => {
    b.inbox = b.inbox.filter((e) => !keys.includes(e.key));
    b.seen = [...(b.seen || []), ...keys].slice(-SEEN_MAX);
    return b;
  }, now);
}

// The budgets a turn's events use (sign 1), or give back (sign -1: the turn is sent again, so it counts once).
function countTurn(counts, events, head, sign) {
  const c = { ...emptyCounts(), ...(counts || {}) };
  const at = head ?? "-";
  c.turns = Math.max(0, c.turns + sign);
  if (events.some((e) => e.kind === "ci-fix")) c.ciFix = { ...c.ciFix, [at]: Math.max(0, (c.ciFix[at] ?? 0) + sign) };
  if (events.some((e) => e.kind === "sync-main")) c.syncMain = Math.max(0, c.syncMain + sign);
  return c;
}

// Records the intent of a turn before anything is sent: the run, its kind, head and events leave the inbox, and the
// budgets count it. A turn that fails before its report goes back to the inbox (requeueTurn).
export function beginTurn(state, issue, { run, kind, head = null, events = [], pr = null }, now = Date.now()) {
  return editBinding(state, issue, (b) => {
    const keys = events.map((e) => e.key);
    b.inbox = b.inbox.filter((e) => !keys.includes(e.key));
    b.seen = [...(b.seen || []), ...keys].slice(-SEEN_MAX);
    if (pr && !b.pr) b.pr = pr;
    b.counts = countTurn(b.counts, events, head, 1);
    delete b.split;
    delete b.refusal;
    b.turn = { run, kind, head, events, previousHandoverHead: b.lastHandoverHead ?? null, ...(b.handoverPending ? { handoverPending: true } : {}), at: new Date(now).toISOString() };
    remember(b, "turn", now, { run, kind, head });
    return b;
  }, now);
}

// Record the binding before building or sending the prompt.
export function prepareImplementerTurn(state, job, record, phase, head, config, now) {
  const text = phase === "implement" ? `Implement issue #${job.issue}.` : `${phase} for ${job.pr ? `PR #${job.pr}` : `#${job.issue}`}.`;
  const events = job.turn?.events ?? [{ key: `start:${record.run}`, kind: phase, head: null, source: sourceOf(job), text }];
  const { turn } = beginTurn(state, job.issue, {
    run: record.run, kind: phase, head: head ?? job.turn?.head ?? null, events, pr: job.pr,
  }, now);
  // The handover rules experiment: record the issue's arm on the run. With the key off nothing is stored.
  if (config?.handoverRulesExperiment === true && job.issue) {
    record = updateRun(state, record.run, { handoverRulesExperiment: rulesAssignment(record.repo, job.issue) }, now);
  }
  return { job: { ...job, phase, turn }, record };
}

// Ends the binding's turn when `run` is it. outcome: the run's report status or end state.
export function endTurn(state, issue, run, outcome, now = Date.now()) {
  return editBinding(state, issue, (b, cur) => {
    if (!cur || b.turn?.run !== run) return null;
    b.turn = null;
    // A turn that settles without a failure starts the budgets of recoveries and automatic resumes over.
    if (!["lost", "failed", "cancelled", "no_report"].includes(outcome)) b.counts = { ...emptyCounts(), ...b.counts, recoveries: 0, unpushedResumes: 0 };
    remember(b, "turn.end", now, { run, outcome });
    return b;
  }, now);
}

// The turn of `run` could not finish (its session was lost, or it could not start): its events go back to the front of
// the inbox, with the budgets they used, so the next turn sends them again through the recovery order and counts them
// once. Past LIMITS.recoveries in a row, a stall.
// A run that was not the binding's turn (an adopted or hand-made run) leaves an event of its phase instead.
// `countRecovery: false` (the engine gave the turn up because its provider is gone, or a maintainer moved it) leaves the
// recoveries budget alone: no session was lost. A binding made here takes the run's provider and model as its pin, so the
// next turn does not start on another provider without the maintainer.
export function requeueTurn(state, run, reason, now = Date.now(), { countRecovery = true } = {}) {
  const issue = run.ref?.issue;
  if (!issue) return null;
  let stalled = null;
  const b = editBinding(state, issue, (b) => {
    const own = b.turn?.run === run.run;
    // The turn's events are sent again: they give back the budgets they used, so a recovered turn counts once.
    // Requeued events whose cause survives a head change clear `head` to null (keeping `fromHead` for head-aware
    // readers such as work handback). Head-bound events (ci-fix, sync-main) keep `head` so they still drop on a new head.
    if (own) b.counts = countTurn(b.counts, b.turn.events, b.turn.head, -1);
    const events = own
      ? b.turn.events.map((e) => (HEAD_BOUND_KINDS.has(e.kind) ? e : { ...e, head: null, ...(e.head ? { fromHead: e.head } : {}) }))
      : [{ key: `retry:${run.run}`, kind: TURN_KINDS.includes(run.phase) ? run.phase : run.ref?.pr ? "revise" : "implement", head: null, source: "engine", text: `Continue the ${run.phase ?? "implement"} work of run ${run.run}.`, at: new Date(now).toISOString() }];
    const keys = events.map((e) => e.key);
    b.inbox = [...events, ...b.inbox.filter((e) => !keys.includes(e.key))];
    b.seen = (b.seen || []).filter((k) => !keys.includes(k));
    if (own) b.turn = null;
    if (run.ref?.pr && !b.pr) b.pr = run.ref.pr;
    // A paused binding (work.mjs) counts no recovery: stopping its turn is the maintainer's pause, not a lost session.
    if (!b.provider && run.provider) Object.assign(b, { provider: run.provider, model: run.model ?? null, thinking: run.thinking ?? null });
    b.counts = { ...emptyCounts(), ...b.counts, recoveries: (b.counts?.recoveries ?? 0) + (b.paused || !countRecovery ? 0 : 1) };
    remember(b, "turn.requeue", now, { run: run.run, reason });
    if (b.counts.recoveries > LIMITS.recoveries && !b.stall && !b.paused) {
      stalled = `the session could not be recovered ${b.counts.recoveries} times in a row (${reason})`;
      b.stall = { reason: stalled, at: new Date(now).toISOString() };
    }
    return b;
  }, now);
  if (stalled) recordStall(state, { key: stallKey(issue), kind: "implementer", issue, pr: b.pr ?? null, provider: b.provider ?? null, model: b.model ?? null, reason: stalled }, now);
  return b;
}

// A run that failed or gave no report while its worktree holds commits on no remote (`info` from worktreeLeftovers) gets
// one automatic turn that names what it left, before a stall opens a card. Returns true when the turn is queued.
// The budget is `counts.unpushedResumes` (1): it starts over when a turn settles without a failure or a maintainer lifts a stall (a lift that keeps the counts leaves it).
export function autoResumeUnpushed(state, issue, run, info, now = Date.now()) {
  if (!info?.commits?.length) return false;
  const b = readBinding(state, issue);
  if (!b || b.paused || b.stall || (b.counts?.unpushedResumes ?? 0) >= 1) return false;
  const files = info.files ?? [];
  const text = [
    `The previous turn (run ${run.run}) ended before it handed over. Its worktree holds ${info.commits.length} commit(s) on no remote branch: ${info.commits.slice(0, 5).join(", ")}${info.commits.length > 5 ? ", and more" : ""}.`,
    files.length ? `It also holds ${files.length} uncommitted file(s): ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", and more" : ""}.` : "It holds no uncommitted file.",
    "Read the state with git status and git log. Finish the work: run `apm-flow test` in the foreground and read its exit code, push, update the PR body, and hand over. Keep the work, and never reset or delete it.",
  ].join("\n");
  const kind = b.pr || run.ref?.pr ? "revise" : "implement";
  editBinding(state, issue, (x) => {
    x.counts = { ...emptyCounts(), ...x.counts, unpushedResumes: (x.counts?.unpushedResumes ?? 0) + 1 };
    remember(x, "turn.auto-resume", now, { run: run.run, commits: info.commits.length });
    return x;
  }, now);
  postEvent(state, issue, { key: `auto-resume:${run.run}`, kind, source: "engine", text }, now);
  state.events.append({ kind: "implementer.auto-resume", issue, run: run.run, commits: info.commits.length, files: files.length }, now);
  return true;
}

// The backend could not say whether the bound session is alive (a disconnect): the turn waits.
export const UNKNOWN = Symbol("unknown");
// The run of the binding's last turn before `run`, or null.
export const lastTurnRun = (b, run) => [...(b?.history ?? [])].reverse().find((h) => h.what === "turn" && h.run !== run)?.run ?? null;

// The bound agent's backend handle on this backend, or null (the binding also notes the provider and model it runs on).
export function boundHandle(b, backend) {
  const handle = { ...(b?.agent ?? {}) };
  delete handle.provider;
  delete handle.model;
  delete handle.kitVersion;
  delete handle.guidance;
  return handle.agentId && handle.kind === backend.kind ? handle : null;
}

// Binds a (new) session to the issue: the agent (with the provider and model it runs on), and on the first binding the
// pinned provider, model and thinking. how: "create" (the first session), "fork" (a replacement carrying the
// conversation) or "github" (a replacement that reads its context from GitHub).
export function bindAgent(state, issue, { agent, provider, model, thinking, worktree = null, worktreeKey = null, pr = null, browser = false }, how, now = Date.now()) {
  return editBinding(state, issue, (b) => {
    // The plan of the issue needs a browser (admission saw it on the first start): a later handoff keeps to providers that can run one.
    if (browser) b.browser = true;
    b.agent = { ...agent, provider: provider ?? null, model: model ?? null };
    // An external session (the maintainer's own, hand-back card) runs on its own provider and model: the pin follows it.
    if (!b.provider || agent?.external === true) Object.assign(b, { provider: provider ?? null, model: model ?? null, thinking: thinking ?? null });
    // A re-pin that named only the provider takes the model its first session resolved.
    else if (b.provider === provider && b.model == null) Object.assign(b, { model: model ?? null, thinking: thinking ?? null });
    if (worktree) b.worktree = worktree;
    if (worktreeKey) b.worktreeKey = worktreeKey;
    if (pr && !b.pr) b.pr = pr;
    delete b.freshSession;
    delete b.replaceApproved;
    remember(b, "bind", now, { how, agentId: agent?.agentId ?? null });
    return b;
  }, now);
}

// A continuation turn reached the bound session: the session now knows the kit version of that prompt. Called only after
// the send succeeded, so a failed or quota-suspended send keeps the older version and the next try repeats the line.
export function recordSessionKitVersion(state, issue, kitVersion, now = Date.now()) {
  if (!kitVersion) return null;
  return editBinding(state, issue, (b, cur) => {
    if (!cur?.agent || cur.agent.kitVersion === kitVersion) return null;
    b.agent = { ...b.agent, kitVersion };
    return b;
  }, now);
}

// A continuation turn reached the bound session: it now holds the repository guidance of that prompt. `hash` is the hash
// the prompt carried, or null when the guidance is empty (the record is then dropped, so a removal is said once). Called
// only after the send succeeded, like recordSessionKitVersion. A binding with no record and no guidance stays unchanged.
export function recordSessionGuidance(state, issue, hash, now = Date.now()) {
  return editBinding(state, issue, (b, cur) => {
    if (!cur?.agent || (cur.agent.guidance ?? null) === (hash ?? null)) return null;
    const { guidance, ...agent } = b.agent;
    b.agent = hash ? { ...agent, guidance: hash } : agent;
    return b;
  }, now);
}

// The head the implementer handed over to the verifier: the start of the next incremental self-review. It comes from
// the implementer's report (`head`); a report without one leaves the handover pending until the verifier reports the
// head it checked (settleHandover), never a head guessed from an older snapshot.
export function recordHandover(state, issue, head, now = Date.now()) {
  return editBinding(state, issue, (b, cur) => {
    if (!cur) return null;
    if (head) b.lastHandoverHead = head;
    b.handoverPending = !head;
    b.handovers = (b.handovers ?? 0) + 1;
    remember(b, "handover", now, { head: head ?? null });
    return b;
  }, now);
}

// The range the verifier checks the incremental self-review against: the latest handover head and the one before it
// (null on the first handover, when the self-review covers the whole change).
export function handoverRange(b) {
  const heads = (b?.history || []).filter((h) => (h.what === "handover" || h.what === "handover.settled") && h.head).map((h) => h.head);
  const current = b?.lastHandoverHead ?? heads.at(-1) ?? null;
  const previous = [...heads].reverse().find((h) => h !== current) ?? null;
  return { current, previous, handovers: b?.handovers ?? 0 };
}

// A turn is over once its run was routed (or ended without anything left to route).
export const turnOver = (r) => !r || Boolean(r.routed) || ["recorded", "cancelled"].includes(r.state);

// A verifier's report about the issue's PR: the head it checked settles a pending handover.
export function settleHandover(state, issue, head, now = Date.now()) {
  if (!head || !readBinding(state, issue)?.handoverPending) return null;
  return editBinding(state, issue, (b, cur) => {
    if (!cur || !b.handoverPending) return null;
    b.lastHandoverHead = head;
    b.handoverPending = false;
    remember(b, "handover.settled", now, { head });
    return b;
  }, now);
}

// Changes the issue's pinned provider, model and thinking: only on the maintainer's answer to an implementer-handoff
// decision (recovery step 4, tick.mjs handoffDecision). The next turn goes to a replacement on the new model, carrying
// the old conversation where the backend can fork it; without a model, the replacement's resolved model is pinned.
export function repinBinding(state, issue, { provider, model = null, thinking = null, refuseIfActive = false }, by, now = Date.now()) {
  if (!provider) throw new Error("a re-pin names the provider");
  const b = editBinding(state, issue, (b, cur) => {
    if (!cur) return null;
    if (refuseIfActive) {
      const turn = cur.turn?.run ? readRun(state, cur.turn.run) : null;
      if (turn && ACTIVE_STATES.includes(turn.state)) {
        throw Object.assign(new Error(`#${issue} already has an active implementer turn (${turn.run}, ${turn.state}); nothing moved`), { code: "NOT_STUCK" });
      }
    }
    remember(b, "repin", now, { by, from: { provider: b.provider, model: b.model }, to: { provider, model } });
    delete b.refusal;
    return Object.assign(b, { provider, model, thinking });
  }, now);
  if (b) state.events.append({ kind: "implementer.repin", issue, by, provider, model }, now);
  return b;
}

// The maintainer asked for a fresh session on the same model (a `fresh` answer): the next turn starts a new session that
// reads the issue's state from GitHub instead of the bound conversation; the old agent is archived once the new one is
// bound (bindAgent clears the flag). The stall is lifted and the budgets start over, as for a retry.
export function freshSession(state, issue, by, now = Date.now()) {
  const b = editBinding(state, issue, (b, cur) => {
    if (!cur) return null;
    b.freshSession = { by, at: new Date(now).toISOString() };
    remember(b, "fresh", now, { by });
    return b;
  }, now);
  if (b) unstallBinding(state, issue, by, now);
  return b;
}

// Cancels one suspended run under its run lock. A terminal run is skipped (false). A run that resumed, or with
// `guardIntent` one that may have its resume message delivered (`suspension.intent`), throws DELIVERING: the old
// session may still work, so the issue must not move. A caller that has reconciled the delivery already (the quota card)
// leaves `guardIntent` off.
function cancelSuspended(runsTarget, runId, patch, now, { guardIntent }) {
  return stateOf(runsTarget).runLock(runId, () => {
    const cur = readRun(runsTarget, runId);
    if (!cur || (cur.state !== "suspended" && !ACTIVE_STATES.includes(cur.state))) return false;
    if (cur.state !== "suspended" || (guardIntent && cur.suspension?.intent)) {
      throw Object.assign(new Error("a resume message of its suspended run may have been delivered; try again once the backend confirms it"), { code: "DELIVERING" });
    }
    transition(runsTarget, runId, "cancelled", patch, now);
    return true;
  });
}

// Moves the issue's implementer to `target`, on the maintainer's word only (an implementer-handoff answer, or Hand off
// on a turn waiting for quota): a turn still waiting on quota gives way and its events go back to the inbox, the binding
// is re-pinned, and the next turn goes to a session on `target` (carrying the old conversation where the backend can
// fork it, else reading the issue's state on GitHub). Returns the binding, or null when the issue has none.
export function moveImplementer(engine, issue, target, { by, why, pr = null, refuseIfActive = false, guardIntent = false, model = null, thinking = null }, now = Date.now()) {
  const { state } = engine;
  if (!readBinding(state, issue)) return null;
  // Every suspended run of the issue gives way, not only the current turn: a detached one (a revived run, an old turn)
  // would else keep the issue's target and resume on the provider it was moved from. The runs go first, each under its
  // run lock: a run whose resume message may be delivered (or that already resumed) is never cancelled, and the tick
  // writes that intent under the same lock only while the run is suspended, so one of the two wins. Nothing is
  // re-pinned after a refusal.
  const runsTarget = engine.dir ?? state;
  const moved = listRuns(runsTarget, { state: "suspended" }).filter((r) => r.role === "implementer" && r.ref?.issue === issue)
    .filter((run) => cancelSuspended(runsTarget, run.run, { note: `moved to ${target}: ${why}`, routed: { at: new Date(now).toISOString(), next: "retry", by } }, now, { guardIntent }));
  // Re-pin under the binding lock (when refuseIfActive is set, the active-turn check runs on the exact binding version
  // being mutated so a concurrent beginTurn cannot be overwritten or produce a second run).
  const turnRun = readBinding(state, issue)?.turn?.run;
  const b = repinBinding(state, issue, { provider: target, model, thinking, refuseIfActive }, by, now);
  if (!b) return null;
  for (const run of moved) if (turnRun === run.run) requeueTurn(state, run, `moved to ${target} by ${by}`, now, { countRecovery: false });
  approveReplacement(state, issue, by, now);
  postEvent(state, issue, {
    key: `move:${issue}@${new Date(now).toISOString()}`, kind: (pr ?? b.pr) ? "revise" : "implement", source: "maintainer", pr: pr ?? b.pr ?? null,
    text: `The maintainer moved #${issue} to ${target}: continue the work from its current GitHub state.`,
  }, now);
  return readBinding(state, issue);
}

// The implementer split the issue (report `split`): the parent becomes a tracker and gets no more turns, so the binding
// is released (its session archived, stopClosedWork) once the issue has no open PR; a new turn before that keeps it.
export function markSplit(state, issue, pr = null, now = Date.now()) {
  return editBinding(state, issue, (b, cur) => {
    if (!cur) return null;
    b.split = { at: new Date(now).toISOString() };
    if (pr && !b.pr) b.pr = pr;
    remember(b, "split", now, { pr: pr ?? null });
    return b;
  }, now);
}

// Marks a binding whose plan needs a browser (one bound before the field existed). Nothing is written for a binding
// that is gone or already marked.
export function recordBrowser(state, issue, now = Date.now()) {
  return editBinding(state, issue, (b, cur) => (!cur || cur.browser === true ? null : Object.assign(b, { browser: true })), now);
}

// Whether the binding's work needs a browser and its pinned provider cannot run one: only a handoff ends a stall of it.
export const browserPinned = (b) => b?.browser === true && !canRunBrowser(b.provider);

// Stalls the binding (no turn is sent until the maintainer's next event) and records the fact in stalls.json.
// `ask: "implementer-handoff"`: only a model change ends this stall (stalled.mjs asks for one).
export function stallBinding(state, issue, reason, now = Date.now(), { ask = null, sessionGone = false, notStarted = false, run = null, cause = null } = {}) {
  const b = editBinding(state, issue, (b) => {
    b.stall = { reason, at: new Date(now).toISOString() };
    remember(b, "stall", now, { reason });
    return b;
  }, now);
  recordStall(state, { key: stallKey(issue), kind: "implementer", issue, pr: b.pr ?? null, run, provider: b.provider ?? null, model: b.model ?? null, reason, ask, cause, ...(sessionGone ? { sessionGone: true } : {}), ...(notStarted ? { notStarted: true } : {}) }, now);
  return b;
}

// The maintainer approved a replacement session (a `retry` of a stall whose session is gone, or Hand off): the next
// turn may start a new agent when the bound one cannot take it. bindAgent clears the approval.
export function approveReplacement(state, issue, by, now = Date.now()) {
  return editBinding(state, issue, (b, cur) => {
    if (!cur) return null;
    b.replaceApproved = { by, at: new Date(now).toISOString() };
    remember(b, "replace.approved", now, { by });
    return b;
  }, now);
}

// Lifts the binding's stall on a `retry` answer to its stalled decision (stalled.mjs): the budgets start over, as on a
// maintainer's event; `keepCounts` (the engine lifting a stall whose cause went away) leaves them as they are. Returns the
// binding, or null when it was not stalled.
export function unstallBinding(state, issue, by, now = Date.now(), { keepCounts = false } = {}) {
  const b = editBinding(state, issue, (b, cur) => {
    if (!cur || !b.stall) return null;
    remember(b, "unstall", now, { by, reason: b.stall.reason });
    b.stall = null;
    if (!keepCounts) b.counts = emptyCounts();
    return b;
  }, now);
  clearStall(state, stallKey(issue), now, `retry by ${by}`);
  return b;
}

// Removes the binding of a merged or closed issue (its agent is archived by the caller).
export function unbind(state, issue, now = Date.now(), why = null) {
  state.bindings.remove(issue);
  clearStall(state, stallKey(issue), now, why);
  state.events.append({ kind: "implementer.unbind", issue, ...(why ? { why } : {}) }, now);
}

const short = (sha) => shortSha(sha, 12) || null;

// What a turn's message says (the launcher puts it in the prompt): the current head, what to handle, and the head of the
// previous handover, where the next incremental self-review starts.
export function turnText(turn) {
  if (!turn) return [];
  const prev = turn.handoverPending
    ? "not recorded (the head of your last apm:awaiting-approval)"
    : turn.previousHandoverHead ?? "none (the first handover reviews the whole PR)";
  return [
    `## This turn: ${turn.kind}`,
    "",
    `Current head: ${turn.head ?? "no PR yet"}. Previous handover head: ${prev}.`,
    "Start by reading the current GitHub state, even if you remember it: the plan, every open maintainer comment, the latest reviewer and verifier reports, CI, and the PR head. Another session may have worked on this issue before you.",
    "",
    "Handle:",
    ...(turn.events || []).map((e) => (e.relayed
      ? `- [${e.source}, relayed by ${e.relayedBy ?? "the supervisor"}] The maintainer's instruction: ${e.text}`
      : `- [${e.source}${e.head ? `, head ${short(e.head)}` : ""}] ${e.text || e.kind}`)),
    "",
    "When you hand back `awaiting-approval`, set `head` in your report to the full SHA of the PR head you handed over: the engine records it as this issue's handover head.",
  ];
}
