// Host health: one fact for a Paseo connection that keeps failing, in place of one stall card per failed start.
// Each run whose start failed on a connection error (after the retries of launch.mjs) is noted here. When
// `engine.transportFault.failures` distinct runs fail inside `engine.transportFault.windowMinutes`, the engine records
// the fact `paseo-transport` and opens one `host-fault` card keyed on the cause. While the fact stands, the stalls of
// those starts (stall.cause) open no card of their own. The first good start clears the fact, or the maintainer's
// `retry` on the card does; then each held stall is retried once. The engine never reloads the plugin: the card only
// asks the maintainer to do it.
//
//   state.doc("host-health")  { v: 1, failures: [{ run, at }], lastGoodStart, facts: { "paseo-transport": { since, runs, decision } } }
import { dismissDecisions, requestDecision } from "./decisions.mjs";
import { engineState } from "./state/index.mjs";
import { readStalls } from "./stalls.mjs";
import { retryStall, stallDecisionKey } from "./stalled.mjs";

export const TRANSPORT_FAULT = "paseo-transport";
const EMPTY = { v: 1, failures: [], lastGoodStart: null, facts: {} };
const iso = (at) => new Date(at).toISOString();

const readHealth = (state) => ({ ...EMPTY, ...(state.doc("host-health").get(null) ?? {}) });

export function transportFaultConfig(engine) {
  const c = engine.config?.engine?.transportFault ?? {};
  return { failures: Number.isInteger(c.failures) && c.failures >= 1 ? c.failures : 3, windowMinutes: Number.isInteger(c.windowMinutes) && c.windowMinutes >= 1 ? c.windowMinutes : 10 };
}

// A run that failed to start because the connection to Paseo failed on its last try. launch.mjs marks it
// (`startFailedOn`) where it notes the failure: an old connection error in `startRetries` does not count when a later
// error of another kind ended the run.
export const isTransportStartFailure = (run) => run?.state === "failed" && run.startFailedOn === "transport";

// The cause a stall of `run` carries: the fault's name when the run failed at start on the connection, else null.
export const stallCauseOf = (run) => (isTransportStartFailure(run) ? TRANSPORT_FAULT : null);

export const hostFaultActive = (state) => Boolean(readHealth(state).facts[TRANSPORT_FAULT]);

// One entry for each run: a run that fails twice counts once.
export function noteTransportStartFailure(engine, run, now = engine.now()) {
  const state = engineState(engine);
  state.doc("host-health").update((doc) => {
    const d = { ...EMPTY, ...(doc ?? {}) };
    if (d.failures.some((f) => f.run === run.run)) return undefined;
    return { ...d, failures: [...d.failures, { run: run.run, at: iso(now) }] };
  });
}

// A new agent reached `running`: the connection works. Written only while failures or a fact wait for it.
export function noteGoodStart(engine, now = engine.now()) {
  const state = engineState(engine);
  state.doc("host-health").update((doc) => {
    const d = { ...EMPTY, ...(doc ?? {}) };
    if (!d.failures.length && !Object.keys(d.facts).length) return undefined;
    return { ...d, failures: [], lastGoodStart: iso(now) };
  });
}

// The stalls the fact holds back.
const heldStalls = (state) => readStalls(state).filter((s) => s.cause === TRANSPORT_FAULT);

const RETRIED_KEEP = 100;

// Clears the fact, dismisses its card and retries each held stall once. Returns the jobs the retries queue.
// A stall that an earlier clear already retried is not retried again by itself (`retried`): it failed again, so with the
// fact gone its own card opens. This ends a loop of fault, good start and retry. `force` (the maintainer's answer) retries all.
export function clearHostFault(engine, why, now = engine.now(), { force = false } = {}) {
  const state = engineState(engine);
  const { facts: { [TRANSPORT_FAULT]: fact }, retried = [] } = readHealth(state);
  if (!fact) return [];
  const retry = heldStalls(state).filter((s) => force || !retried.includes(s.key));
  state.doc("host-health").update((doc) => {
    const { [TRANSPORT_FAULT]: _gone, ...facts } = doc.facts;
    return { ...doc, failures: [], facts, retried: [...new Set([...(doc.retried ?? []), ...retry.map((s) => s.key)])].slice(-RETRIED_KEEP) };
  });
  state.events.append({ kind: "host.fault.cleared", key: TRANSPORT_FAULT, since: fact.since, why }, now);
  dismissDecisions(state, (d) => d.kind === "host-fault" && d.key === faultKey(fact), "the Paseo connection recovered", now);
  const jobs = [];
  for (const s of retry) {
    jobs.push(...retryStall(engine, s, { by: "engine", key: `host-fault:${fact.since}:${s.key}`, cause: `host-fault:${fact.since}`, why: "the Paseo connection recovered", now }));
  }
  return jobs;
}

// The `wait` answer: the fact stays, and the card comes back after the window, so held work is never left with no card.
// `since` names the fact the answered card was about: an answer to an older card does not defer a newer fact.
export function deferHostFault(engine, now = engine.now(), since = null) {
  const { windowMinutes } = transportFaultConfig(engine);
  engineState(engine).doc("host-health").update((doc) => {
    const fact = doc?.facts?.[TRANSPORT_FAULT];
    if (!fact || (since && fact.since !== since)) return undefined;
    return { ...doc, facts: { ...doc.facts, [TRANSPORT_FAULT]: { ...fact, decision: null, quietUntil: iso(now + windowMinutes * 60000) } } };
  });
}

const faultKey = (fact) => `host-fault:${TRANSPORT_FAULT}@${fact.since}`;

function faultDecision(engine, fact, now) {
  const { windowMinutes } = transportFaultConfig(engine);
  return requestDecision(engineState(engine), {
    kind: "host-fault", key: faultKey(fact), target: "repo", ref: null,
    title: "Paseo connection",
    titleMsg: { key: "kit.decision.hostFault.title" },
    question: `${fact.runs.length} worker starts failed on a Paseo connection error since ${fact.since}. Reloading the plugin (\`paseo plugin reload apm\`) usually repairs this. Reload only when no implementer is active, or after \`apm-flow engine quiesce --wait\` completes. The engine never reloads the plugin itself.`,
    questionMsg: { key: "kit.decision.hostFault.question", vars: { count: fact.runs.length, since: String(fact.since) } },
    options: [
      { id: "retry", label: "Reloaded: retry the held starts", labelMsg: { key: "kit.decision.hostFault.retry.label" }, maintainerOnly: true, effect: "clears the Paseo connection fault and runs each held start again once; the engine does not reload the plugin", effectMsg: { key: "kit.decision.hostFault.retry.effect" } },
      { id: "wait", label: "Wait", labelMsg: { key: "kit.decision.hostFault.wait.label" }, effect: `keeps the fault until the first start that works clears it; this card comes back after ${windowMinutes} minutes if the fault still stands`, effectMsg: { key: "kit.decision.hostFault.wait.effect", vars: { minutes: windowMinutes } } },
    ],
    context: { cause: TRANSPORT_FAULT, since: fact.since },
  }, now).decision;
}

// Runs each tick before the stall cards open. Returns the ids of the decisions it opened. `enqueue` takes the jobs a clear queues.
export function evaluateHostHealth(engine, now = engine.now(), { enqueue = null } = {}) {
  const state = engineState(engine);
  const { failures: need, windowMinutes } = transportFaultConfig(engine);
  const doc = readHealth(state);
  const fact = doc.facts[TRANSPORT_FAULT];
  if (fact) {
    if (doc.lastGoodStart && Date.parse(doc.lastGoodStart) > Date.parse(fact.since)) {
      const jobs = clearHostFault(engine, "a start worked again", now);
      if (jobs.length) enqueue?.(jobs);
      return [];
    }
    if (fact.decision || (fact.quietUntil && now < Date.parse(fact.quietUntil))) return [];
    const d = faultDecision(engine, fact, now);
    state.doc("host-health").update((cur) => ({ ...cur, facts: { ...cur.facts, [TRANSPORT_FAULT]: { ...fact, decision: d.id } } }));
    return [d.id];
  }
  const recent = doc.failures.filter((f) => Date.parse(f.at) >= now - windowMinutes * 60000);
  if (recent.length !== doc.failures.length) state.doc("host-health").update((cur) => ({ ...cur, failures: recent }));
  const runs = [...new Set(recent.map((f) => f.run))];
  if (runs.length < need) return [];
  const since = iso(now);
  const next = { since, runs, decision: null };
  state.doc("host-health").update((cur) => ({ ...cur, facts: { ...cur.facts, [TRANSPORT_FAULT]: next } }));
  state.events.append({ kind: "host.fault", key: TRANSPORT_FAULT, since, runs }, now);
  // The cards of the first failures opened before the fact existed: the one card replaces them. The stalls stay.
  const held = new Set(heldStalls(state).map(stallDecisionKey));
  dismissDecisions(state, (d) => d.kind === "stalled" && held.has(d.key), "grouped under the Paseo connection card", now);
  const d = faultDecision(engine, next, now);
  state.doc("host-health").update((cur) => ({ ...cur, facts: { ...cur.facts, [TRANSPORT_FAULT]: { ...next, decision: d.id } } }));
  return [d.id];
}
