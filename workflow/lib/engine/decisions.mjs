// Decision requests, decisions/ (docs/architecture-v3 section 10). Kinds (host-fault: the one card for a failing Paseo connection, host-health.mjs):
//   ask                  an implementer's or planner's needs-user report (maintainer-only): the report's options, else
//                        Reply / Give up; the answer is posted, lifts the engine's Blocked and wakes the worker (asks.mjs)
//   implementer-handoff  move an issue's implementer to another model (maintainer-only; the supervisor may recommend)
//   stalled              a recorded stall (stalls.json): retry or hold (the supervisor or the maintainer answers)
//   quota                legacy only: replaced by the engine's weekly quota pause in quota.mjs; open cards from older
//                        engines are dismissed on tick (kept in DECISION_KINDS for stored decisions)
//   quota-handoff        a run that has waited 2 hours for quota while another provider of its role has quota: move it
//                        there or keep waiting (maintainer-only; quota-waits.mjs)
// At most one decision is open per target (issue or PR) and kind: a newer request supersedes the older one, which is
// closed with status `superseded` and `supersededBy`. A request states its facts (original model, proposed model,
// quota now) and what each option does; it is answered with `apm-flow decide <id> <option> [--note ...]`, and the
// supervisor may store a recommendation on it (`apm-flow decide recommend <id> <option> --why ...`). The engine applies
// the answer (tick.mjs route); it never guesses.
import { UNKNOWN_MODEL_KEY } from "./stalls.mjs";
import { assertPublicText } from "../../../server/github-privacy.mjs";
import { sameName } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { isMaintainer } from "../protocol.mjs";
import { patternMatchesShape } from "../proposal-shape.mjs";
import { supervisorModeOf } from "../supervisor-mode.mjs";
import { checkedSubscription, parseOn } from "./subscription.mjs";
import { stateOf } from "./state/index.mjs";

export const DECISION_KINDS = ["implementer-handoff", "stalled", "ask", "quota", "quota-handoff", "rule-gap", "host-fault", "follow-up-missing"];
const OPTION = /^[A-Za-z][\w-]{0,31}$/;
const err = (message, code) => Object.assign(new Error(message), { code });

// The first argument of each function is the engine state (or a directory, through the temporary stateOf seam). Every
// write runs under the decisions lock and logs its event inside it.
export const allDecisions = (st) => stateOf(st).decisions.all();
export const openDecisions = (st) => stateOf(st).decisions.open();
export const answeredDecisions = (st) => allDecisions(st).filter((d) => d.status === "answered");
export const readDecision = (st, id) => stateOf(st).decisions.get(id);
// A test "is the ask card of this run settled?" (answered, superseded or dismissed: its status is not open). A run
// with no card is not settled. Reads the decisions once; null when the engine has no state (tests of the gate alone).
// A card answered with "drop" (Give up) is not settled: the engine closes the PR next, so no verifier must start.
// A run linked to a card (`context.linked`, linkAsk) is settled when that card is. On a card with linked runs an answer
// counts only once askStep has carried it out (`answer.applied`): before that the implementer is not yet woken, and a
// verifier must not run beside it.
export function askSettledOf(st) {
  if (!st) return null;
  const carriedOut = (d) => d.status !== "answered" || Boolean(d.answer?.applied) || !d.context?.linked?.length;
  const runs = new Set(allDecisions(st).filter((d) => d.kind === "ask" && d.status !== "open" && carriedOut(d) && d.answer?.option !== "drop").flatMap((d) => [d.run, ...(d.context?.linked ?? []).map((l) => l.run)]).filter(Boolean));
  return (run) => Boolean(run) && runs.has(run);
}

// A test "does PR `pr` have an open verifier question that names no head (a legacy one) or this head?" A legacy
// needs-user report has no head, so the report cannot hold the head, but its open card still asks the maintainer.
export function askOpenOf(st) {
  if (!st) return null;
  const open = openDecisions(st).filter((d) => d.kind === "ask");
  // A verifier linked to another card (linkAsk) asks through that card, so the card holds the PR in the same way.
  const verifierAsks = open.flatMap((d) => [
    ...(d.context?.role === "verifier" ? [{ pr: d.ref?.pr, head: d.context.head }] : []),
    ...(d.context?.linked ?? []).filter((l) => l.role === "verifier").map((l) => ({ pr: l.pr, head: l.head })),
  ]);
  return (pr, head) => verifierAsks.some((a) => a.pr === pr && (!a.head || a.head === head));
}

// Links a run to the open ask card `id` instead of opening a card of its own: its question is the same one (the worker's
// `sameAs`). The card must be an open worker card (implementer or verifier, no engine card) on the same PR or issue, and
// not the run's own. Records { role, run, issue, pr, head, at, priorState, engineBlocked } on `context.linked`, once per run.
// Returns the card, or null with no change when the link is refused. A repeat of the same run changes nothing.
const linkable = (d, link) => {
  const ctx = d?.context ?? {};
  if (!d || d.kind !== "ask" || d.status !== "open" || !["implementer", "verifier"].includes(ctx.role) || ctx.stage || ctx.grant || d.run === link.run) return false;
  return Boolean((link.pr && d.ref?.pr === link.pr) || (link.issue && d.ref?.issue === link.issue));
};

export function linkAsk(st, id, link, now = Date.now()) {
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const d = state.decisions.get(id);
    if (!linkable(d, link)) return null;
    const ctx = d.context ?? {};
    if ((ctx.linked ?? []).some((l) => l.run === link.run)) return d;
    const entry = { role: link.role, run: link.run, issue: link.issue ?? null, pr: link.pr ?? null, head: link.head ?? null, at: new Date(now).toISOString(), priorState: link.priorState ?? null, engineBlocked: link.engineBlocked === true };
    const next = { ...d, context: { ...ctx, linked: [...(ctx.linked ?? []), entry] } };
    state.decisions.put(next);
    state.events.append({ kind: "decision.linked", id, run: link.run, role: link.role }, now);
    return next;
  });
}

// The target a decision is about (the caller may name it): its issue, else its PR.
export const targetOf = (ref) => (ref?.issue ? `issue-${ref.issue}` : ref?.pr ? `pr-${ref.pr}` : "repo");
const where = (ref) => (ref?.issue ? `#${ref.issue}${ref.pr ? ` (PR #${ref.pr})` : ""}` : ref?.pr ? `PR #${ref.pr}` : "the repository");

// Validates an optional engine i18n message `{ key, vars? }`. Throws on a bad shape because only engine code calls requestDecision.
function checkedMessage(msg, field) {
  if (msg === undefined || msg === null) return undefined;
  if (typeof msg !== "object" || Array.isArray(msg)) throw new Error(`${field} must be a { key, vars } object`);
  if (typeof msg.key !== "string" || !msg.key.trim()) throw new Error(`${field} needs a non-empty string key`);
  if (msg.vars === undefined) return { key: msg.key };
  if (!msg.vars || typeof msg.vars !== "object" || Array.isArray(msg.vars)) throw new Error(`${field}.vars must be an object`);
  const vars = {};
  for (const [k, v] of Object.entries(msg.vars)) {
    if (typeof v !== "string" && !(typeof v === "number" && Number.isFinite(v))) {
      throw new Error(`${field}.vars.${k} must be a string or finite number`);
    }
    vars[k] = v;
  }
  return { key: msg.key, vars };
}

// Opens a request { kind, key, target?, ref, question, questionMsg?, title?, titleMsg?, facts: {original, proposed, quota},
// options: [{id, label, labelMsg?, effect, effectMsg?}], maintainerOnly?, run?, context? }. `key` names the situation: while a
// request with the same key is open it is returned as it is; an open one of the same kind and target with another key is
// superseded by the new one. Returns { created, decision, superseded }.
function canReplace(same, req) {
  if (!req.replaceOpen) return false;
  return same.kind !== "quota-handoff" || !same.options.some((o) => o.id === "fresh");
}

function skipReplaceOpen(all, same, req) {
  if (!req.replaceOpenId) return null;
  if (same && same.id === req.replaceOpenId) return null;
  return { created: false, decision: same ?? all.find((d) => d.id === req.replaceOpenId) ?? null, superseded: null };
}

function buildDecisionRecord(req, { id, seq, target, cleanOptions, at }) {
  return {
    id, seq, kind: req.kind, key: req.key, target, question: req.question.trim(),
    ...(req.questionMsg ? { questionMsg: req.questionMsg } : {}),
    facts: { original: req.facts?.original ?? null, proposed: req.facts?.proposed ?? null, quota: req.facts?.quota ?? null, ...(req.facts?.failure ? { failure: req.facts.failure } : {}) },
    options: cleanOptions,
    ref: req.ref ?? null, run: req.run ?? null,
    ...(req.title ? { title: String(req.title).trim() } : {}),
    ...(req.titleMsg ? { titleMsg: req.titleMsg } : {}),
    ...(req.maintainerOnly ? { maintainerOnly: true } : {}),
    ...(req.context ? { context: req.context } : {}),
    notifySupervisor: req.notifySupervisor !== false,
    status: "open", at, answer: null, recommendation: null,
  };
}

export function requestDecision(st, req, now = Date.now()) {
  if (!DECISION_KINDS.includes(req.kind)) throw new Error(`a decision kind is one of ${DECISION_KINDS.join(", ")}`);
  if (!req.key) throw new Error("a decision request needs a key");
  if (!String(req.question || "").trim()) throw new Error("a decision request needs a question");
  const questionMsg = checkedMessage(req.questionMsg, "questionMsg");
  const titleMsg = checkedMessage(req.titleMsg, "titleMsg");
  const options = req.options || [];
  if (options.length < 2) throw new Error("a decision request needs at least two options");
  const cleanOptions = options.map((o) => {
    if (!OPTION.test(o.id || "")) throw new Error(`option id "${o.id}": a letter, then up to 31 letters, digits, _ or -`);
    if (!String(o.effect || "").trim()) throw new Error(`option ${o.id} needs its effect`);
    const labelMsg = checkedMessage(o.labelMsg, `option ${o.id} labelMsg`);
    const effectMsg = checkedMessage(o.effectMsg, `option ${o.id} effectMsg`);
    return {
      id: o.id, label: o.label, ...(labelMsg ? { labelMsg } : {}), effect: o.effect, ...(effectMsg ? { effectMsg } : {}),
      ...(o.pros?.length ? { pros: o.pros } : {}), ...(o.cons?.length ? { cons: o.cons } : {}),
      ...(o.maintainerOnly ? { maintainerOnly: true } : {}), ...(o.subscribable ? { subscribable: true } : {}),
      ...(o.needsNote ? { needsNote: true } : {}), ...(o.subscribe ? { subscribe: o.subscribe } : {}),
      ...(o.allows ? { allows: { pattern: o.allows.pattern, run: o.allows.run } } : {}),
    };
  });
  if (new Set(options.map((o) => o.id.toLowerCase())).size !== options.length) throw new Error("option ids must differ");
  const target = req.target ?? targetOf(req.ref);
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const all = state.decisions.all();
    const same = all.find((d) => d.status === "open" && d.key === req.key);
    const skipped = skipReplaceOpen(all, same, req);
    if (skipped) return skipped;
    if (same && !canReplace(same, req)) return { created: false, decision: same, superseded: null };
    const seq = state.decisions.nextSeq();
    const id = `d-${seq}`;
    const at = new Date(now).toISOString();
    const older = all.filter((d) => d.status === "open" && d.kind === req.kind && d.target === target);
    for (const d of older) state.decisions.put({ ...d, status: "superseded", supersededBy: id, closedAt: at });
    const decision = buildDecisionRecord({ ...req, questionMsg, titleMsg }, { id, seq, target, cleanOptions, at });
    state.decisions.put(decision);
    state.events.append({ kind: "decision", id, decisionKind: req.kind, key: req.key, target, run: decision.run, ...(older.length ? { supersedes: older.map((d) => d.id) } : {}) }, now);
    return { created: true, decision, superseded: older.map((d) => d.id) };
  });
}

// facts.failure: { summary, error, run, report }, each part optional: what a failed run left behind.
export const failureText = (f) => [
  f.summary ? `report "${f.summary}"` : null,
  f.error ? `last error "${f.error}"` : null,
  f.run ? `run ${f.run} (apm-flow engine run ${f.run})` : null,
  f.report ? `report comment ${f.report}` : null,
].filter(Boolean).join("; ");

// The decision's target as the brief and the history name it: the ref, then its quoted title.
export const decisionTarget = (d) => (d.title ? `${where(d.ref)} "${d.title}"` : where(d.ref));

// A follow-up-missing card names each item and its pattern, so an answer from the CLI never allows a pattern unseen.
const itemsText = (d) => {
  const items = d.kind === "follow-up-missing" ? d.context?.items : null;
  if (!Array.isArray(items) || !items.length) return "";
  return ` Items: ${items.map((i) => `${i.key} (${i.pattern ? `allows \`${i.pattern}\`, ${i.count7d} in 7d` : "not grantable"})`).join("; ")}.`;
};

// The brief the engine sends the supervisor (and `apm-flow decide list` prints): what happened, the facts, each option
// with its effect, the supervisor's recommendation, and the command.
export function describeDecision(d) {
  const f = d.facts || {};
  const facts = d.kind === "ask" || d.kind === "rule-gap" || d.kind === "host-fault" || d.kind === "follow-up-missing" ? "" : ` Facts: ${[
    `original model ${f.original ?? "-"}`,
    `proposed model ${f.proposed ?? "-"}`,
    `quota now: ${f.quota ?? "unknown"}`,
  ].join("; ")}.`;
  const failure = f.failure ? ` What failed: ${failureText(f.failure)}.` : "";
  // An option that allows a command names it in full, so the answer from the CLI or the supervisor's brief never allows a command unseen.
  const allows = (o) => (o.allows ? `; allows \`${o.allows.pattern}\` for ${o.allows.run === "resume" ? "the run this answer starts" : `run ${o.allows.run}`}, until it ends or 24 hours pass` : "");
  const options = d.options.map((o) => `${o.id} (${o.label}${o.maintainerOnly && !d.maintainerOnly ? ", maintainer only" : ""}): ${o.effect}${allows(o)}`).join(" | ");
  const rec = d.recommendation ? ` The supervisor recommends ${d.recommendation.option}: ${d.recommendation.why}.` : "";
  const who = d.maintainerOnly ? " Maintainer only; the supervisor may recommend with `apm-flow decide recommend " + d.id + " <option> --why <text>`."
    : d.options.some((o) => o.maintainerOnly) ? " Options marked maintainer only are the maintainer's; the supervisor may recommend one with `apm-flow decide recommend " + d.id + " <option> --why <text>`." : "";
  const target = decisionTarget(d);
  return `Decision ${d.id} (${d.kind}, ${target}): ${d.question}${itemsText(d)}${facts}${failure} Options: ${options}.${rec}${who} Answer with \`apm-flow decide ${d.id} <${d.options.map((o) => o.id).join("|")}> [--note ...]\`.`;
}

const optionOf = (d, option) => {
  const o = d.options.find((x) => sameName(x.id, String(option || "")));
  if (!o) throw err(`decision ${d.id} offers ${d.options.map((x) => x.id).join(", ")}, not ${option}`, "BAD_OPTION");
  return o;
};
const openOne = (state, id) => {
  const d = state.decisions.get(id);
  if (!d) throw err(`no decision ${id}`, "NO_DECISION");
  if (d.status !== "open") throw err(`decision ${id} is already ${d.status}${d.supersededBy ? ` by ${d.supersededBy}` : ` (${d.answer?.option ?? "-"})`}`, "ANSWERED");
  return d;
};

// Answers an open decision. Option ids match case-insensitively. Throws on an unknown id, a closed decision, an option
// it does not offer, or an agent answering a maintainer-only decision.
// `on` ({ signal, target }, subscription.mjs) makes a `subscribable` option wait for that signal: the engine carries the
// option out when it holds. The release retries the work, so an agent may not set it while the decision's `retry`
// option is the maintainer's.
// What follows "<subject> is maintainer-only:" when `by` is no maintainer; no login at all means gh is not signed in.
const notMaintainer = (by, maintainers) =>
  !maintainers.length ? "the configured maintainers could not be read (fix the config)" : by ? `"${by}" is not in configured maintainers (${maintainers.join(", ")})` : `no GitHub login: sign in with gh as one of the configured maintainers (${maintainers.join(", ")})`;

export function decide(st, id, option, { pattern, note = null, by = null, fromAgent = false, on = null, supervisorMode = "autopilot", maintainers = null, now = Date.now() } = {}) {
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const d = openOne(state, id);
    // null skips the check (an engine-internal caller); a list, even an empty one the CLI passes when the config cannot
    // be read, is enforced: nobody is a maintainer then.
    const checkMaintainer = Array.isArray(maintainers);
    if (d.maintainerOnly) {
      if (fromAgent) throw err(`decision ${id} is maintainer-only and cannot be answered by an agent; recommend an option instead`, "MAINTAINER_ONLY");
      if (checkMaintainer && !isMaintainer(by, maintainers)) throw err(`decision ${id} is maintainer-only: ${notMaintainer(by, maintainers)}`, "MAINTAINER_ONLY");
    }
    if (fromAgent && supervisorMode !== "autopilot") throw err(`the supervisor is ${supervisorMode === "idle" ? "idle" : "in copilot mode"}: only the maintainer answers decisions`, "SUPERVISOR_MODE");
    const o = optionOf(d, option);
    if (o.maintainerOnly) {
      if (fromAgent) throw err(`option ${o.id} of decision ${id} is the maintainer's (it starts a new agent or gives the work up); recommend it instead`, "MAINTAINER_ONLY");
      if (checkMaintainer && !isMaintainer(by, maintainers)) throw err(`option ${o.id} of decision ${id} is maintainer-only: ${notMaintainer(by, maintainers)}`, "MAINTAINER_ONLY");
    }
    if (pattern !== undefined && (d.kind !== "rule-gap" || o.id !== "allow" || !patternMatchesShape(pattern, d.context?.role, d.context?.shape))) {
      throw err("Use a safe pattern that covers the shape of the card, with Allow on a rule-gap decision.", "BAD_PATTERN");
    }
    if (o.needsNote && !String(note || "").trim()) throw err(`option ${o.id} of decision ${id} needs the answer in --note`, "NOTE_REQUIRED");
    // The engine posts the note to GitHub: refuse private text now, while the maintainer can still write it again.
    try {
      assertPublicText(note || "");
    } catch (e) {
      if (e.code !== "PRIVATE_CONTENT") throw e;
      throw err(`decision ${id}: the note holds possible private information (${e.kinds.join(", ")}); write it again without that detail`, "PRIVATE_NOTE");
    }
    let sub = null;
    if (on) {
      if (!o.subscribable) throw err(`option ${o.id} of decision ${id} cannot wait for a signal (--on)`, "BAD_ON");
      try {
        sub = typeof on === "string" ? parseOn(on) : checkedSubscription(on);
      } catch (e) {
        throw err(e.message, "BAD_ON");
      }
      if (d.options.some((x) => x.id === "retry" && x.maintainerOnly)) {
        if (fromAgent) throw err(`decision ${id}: --on releases the hold into a retry that starts a new agent, which is the maintainer's; recommend instead`, "MAINTAINER_ONLY");
        if (checkMaintainer && !isMaintainer(by, maintainers)) throw err(`decision ${id}: --on releases the hold into a maintainer-only retry: ${notMaintainer(by, maintainers)}`, "MAINTAINER_ONLY");
      }
    }
    if (fromAgent && o.id === "hold" && !sub && d.context?.cause === UNKNOWN_MODEL_KEY) {
      throw err(`decision ${id}: recommend a new session or specify --on`, "MAINTAINER_ONLY");
    }
    const next = { ...d, status: "answered", answer: { option: o.id, ...(pattern === undefined ? {} : { pattern }), note: note || null, by, ...(fromAgent ? { fromAgent: true } : {}), ...(sub ? { on: { signal: sub.signal, target: sub.target } } : {}), at: new Date(now).toISOString(), applied: null } };
    state.decisions.put(next);
    state.events.append({ kind: "decision.answer", id, option: o.id, by, ...(note ? { note } : {}) }, now);
    return next;
  });
}

// Stores the supervisor's recommendation on an open decision (any kind; a later one replaces it). It answers nothing:
// a maintainer-only decision still waits for the maintainer, who can confirm it with one click.
export function recommend(st, id, option, { why, by = null, supervisorMode = "autopilot", now = Date.now() } = {}) {
  if (supervisorMode === "idle") throw err("the supervisor is idle: it recommends nothing", "SUPERVISOR_MODE");
  if (!String(why || "").trim()) throw err("a recommendation needs --why", "NO_WHY");
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const d = openOne(state, id);
    const o = optionOf(d, option);
    const next = { ...d, recommendation: { option: o.id, why: String(why).trim(), by, at: new Date(now).toISOString() } };
    state.decisions.put(next);
    state.events.append({ kind: "decision.recommend", id, option: o.id, by }, now);
    return next;
  });
}

// The mode from a config reader that may throw (no config in the checkout): the switch then reads as the runtime mode.
export function configuredSupervisorMode(read, dir = null) {
  try {
    return supervisorModeOf(read(), dir);
  } catch (e) {
    ignore("no config: the switch reads as the runtime mode, else copilot", e);
    return supervisorModeOf(null, dir);
  }
}

// What status and the panel show: with the supervisor off every open decision is the maintainer's (display only, never stored).
export const showDecisions = (decisions, mode) => (mode === "idle" ? decisions.map((d) => ({ ...d, maintainerOnly: true })) : decisions);

// Puts an answered decision back to open and keeps the voided answer (an agent's answer the supervisor switch refuses).
export function reopenDecision(st, id, reason, now = Date.now()) {
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const d = state.decisions.get(id);
    if (!d || d.status !== "answered") return null;
    // briefed is dropped too, so the next brief carries the decision to the supervisor again.
    const { answer, briefed: _briefed, ...rest } = d;
    const at = new Date(now).toISOString();
    const entry = { answer, reason, at };
    const rejections = [...(Array.isArray(d.rejections) ? d.rejections : d.voided ? [d.voided] : []), entry];
    const next = { ...rest, status: "open", answer: null, voided: entry, rejections };
    state.decisions.put(next);
    state.events.append({ kind: "decision.reopened", id, option: answer?.option ?? null, by: answer?.by ?? null, reason }, now);
    return next;
  });
}

// Marks an answer as applied by the engine (so it is applied once).
export function markApplied(st, id, what, now = Date.now()) {
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const d = state.decisions.get(id);
    if (!d?.answer) return null;
    const next = { ...d, status: "applied", answer: { ...d.answer, applied: { what, at: new Date(now).toISOString() } } };
    state.decisions.put(next);
    state.events.append({ kind: "decision.applied", id, what }, now);
    return next;
  });
}

// Records that one sub-step of applying an answer is done (answer.steps), so an answer carried out over several ticks
// (a comment, a label, a wake-up: engine/asks.mjs) never repeats a step already done. Returns the steps done.
export function markStep(st, id, step, now = Date.now()) {
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const d = state.decisions.get(id);
    if (!d?.answer) return [];
    const steps = [...new Set([...(d.answer.steps ?? []), step])];
    state.decisions.put({ ...d, answer: { ...d.answer, steps } });
    state.events.append({ kind: "decision.step", id, step }, now);
    return steps;
  });
}

// Whether a maintainer gave the answer: not an agent, and a login among the maintainers (else, with none configured, not the supervisor).
export const authorizedMaintainer = (engine, answer) => {
  if (!answer || answer.fromAgent === true) return false;
  const maintainers = engine.config?.maintainers ?? [];
  return maintainers.length ? isMaintainer(answer.by, maintainers) : Boolean(answer.by && !/^(?:supervisor|overseer)(?::|$)/i.test(answer.by));
};

// A decision grant (workflow/spec/permissions.md, "Decision grants"): the answered option's `allows` pattern, bound to
// one run. `run` is the run the answer starts (a planner's or implementer's card) or, on a supervisor's proposal (context.grant),
// the run it names. Binding happens once, under the decisions lock: the decision keeps `grant: { run, pattern, at, until }`,
// so a replayed start, a later retry or a restart can never bind a second run. The grant ends 24 hours after the answer;
// the broker also ends it with the run (engine/permissions.mjs). Returns the grant, or null when nothing binds:
// not answered, answered by a non-maintainer (`authorized`), no `allows` on the chosen option, another run, already bound,
// or past `until`.
export const GRANT_TTL_MS = 24 * 3600_000;
// A supervisor's proposal names its run; a worker's card matches the role and the issue of the run it started.
const grantTarget = (d, run) => {
  const ctx = d.context ?? {};
  if (ctx.grant) return ctx.grant.run === run.run;
  return ["planner", "implementer"].includes(ctx.role) && ctx.role === run.role && Boolean(run.ref?.issue) && (ctx.issue ?? d.ref?.issue) === run.ref.issue;
};
export function bindGrant(st, id, run, { authorized, now = Date.now() } = {}) {
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const d = state.decisions.get(id);
    const answer = d?.answer;
    if (!d || d.kind !== "ask" || !["answered", "applied"].includes(d.status) || !answer || d.grant) return null;
    const allows = d.options.find((o) => o.id === answer.option)?.allows;
    const until = Date.parse(answer.at) + GRANT_TTL_MS;
    if (!allows || !Number.isFinite(until) || !authorized?.(answer) || !grantTarget(d, run) || now >= until) return null;
    const grant = { run: run.run, pattern: allows.pattern, at: new Date(now).toISOString(), until };
    state.decisions.put({ ...d, grant });
    state.events.append({ kind: "decision.grant", id, run: run.run, pattern: allows.pattern, until: new Date(until).toISOString() }, now);
    return { decision: id, pattern: grant.pattern, until };
  });
}

// Records on a decision's context that the engine lifted the Blocked it had set for it, so it never lifts twice.
export function markLifted(st, id) {
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const d = state.decisions.get(id);
    if (d) state.decisions.put({ ...d, context: { ...d.context, lifted: true } });
  });
}

// Closes the open decisions `pick` selects without an answer (their situation is gone: a stall lifted, the work
// closed). Returns the ids closed.
export function dismissDecisions(st, pick, reason, now = Date.now()) {
  const state = stateOf(st);
  // Most calls close nothing: look first without the lock (the tick's cache), then pick again from the files under it.
  if (!state.decisions.open().some(pick)) return [];
  return state.lock("decisions", () => {
    const ids = [];
    for (const d of state.decisions.open().filter(pick)) {
      state.decisions.put({ ...d, status: "dismissed", dismissed: { reason, at: new Date(now).toISOString() } });
      ids.push(d.id);
    }
    if (ids.length) state.events.append({ kind: "decision.dismissed", ids, reason }, now);
    return ids;
  });
}

// Records that the open decisions `ids` were sent to the supervisor agent `agentId` (engine/supervisor-agent.mjs), so each brief
// goes out once per agent. Returns the ids marked.
export function markBriefed(st, ids, agentId, now = Date.now()) {
  const state = stateOf(st);
  return state.lock("decisions", () => {
    const done = [];
    for (const id of ids) {
      const d = state.decisions.get(id);
      if (!d || d.status !== "open") continue;
      state.decisions.put({ ...d, briefed: { agentId, at: new Date(now).toISOString() } });
      done.push(id);
    }
    if (done.length) state.events.append({ kind: "decision.briefed", ids: done, agentId }, now);
    return done;
  });
}
