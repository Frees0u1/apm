// The maintainer's (or the Autopilot supervisor's) answer to a request the broker left pending, for a live run, a bound
// implementer or the engine's supervisor (spec: workflow/spec/permissions.md section 4). Each target supplies a plain
// adapter; the validation, the grant write, the deny message, the suspension queue, the send with its retryable
// `deliveryError`, the record merge and the `permission.answer` event live here once.
import { firstLine } from "../../../shared/helpers.mjs";
import { requestFromSubject } from "../broker-request.mjs";
import { coversEntry, unitsOf } from "../broker.mjs";
import { matches } from "../rules.mjs";
import { validateEntry } from "../config/permission-entries.mjs";
import { waitMsOf } from "./asktimeout.mjs";
import { engineState } from "./state/index.mjs";

const PERMISSION_ANSWERS = ["deny", "once", "always"];
const invalid = (message) => Object.assign(new Error(message), { code: "INVALID_ANSWER" });

export function isQuestionAsk(ask) {
  return ask?.kind === "question" || ask?.rule === "question" || Boolean(ask?.question);
}

// The text a maintainer Deny sends the agent. A request no rule matched (`needs:<capability>`) also names the capability
// and the grant pattern, and tells the agent to report it instead of sending a similar request.
// `supervisor` (a reason) names the Autopilot supervisor and its reason instead of the maintainer.
// A declined filing (`apm-flow request file`) is not a failure: the message gives the maintainer's note and tells the
// agent to go on with its work. `note`: what the maintainer wrote with the decline.
export function denialMessage(by, ask, tail, { supervisor = false, reason = null, note = null } = {}) {
  if (ask?.held === "intake-file") {
    const who = supervisor ? `The Autopilot supervisor (${by})` : `The maintainer (${by})`;
    return `${who} declined filing this issue.${note ? ` Note: ${note}` : ""} Continue your work and do not run \`apm-flow request file\` again for this draft.`;
  }
  const base = supervisor ? `The Autopilot supervisor (${by}) denied this. Reason: ${reason}. ${tail}` : `The maintainer (${by}) denied this. ${tail}`;
  const m = /^needs:([\w./+-]{1,120})$/.exec(String(ask?.rule ?? ""));
  if (!m) return base;
  // A request of kind `other` (needs:tool) has no grant: the broker never matches one, so no pattern is offered.
  const grantable = !/^tool(\/|$)/.test(m[1]);
  const pattern = grantable && typeof ask?.pattern === "string" && ask.pattern ? ` A grant for it would use the pattern \`${ask.pattern}\`.` : "";
  return `${base} It needed the capability \`${m[1]}\`.${pattern} Name this capability in your report and do not send a similar request.`;
}

function validateQuestionAnswers(ask, answers) {
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw invalid("native questions require a structured answers object");
  const cleaned = {};
  for (const [k, v] of Object.entries(answers)) {
    if (typeof k !== "string" || !k.trim()) continue;
    if (typeof v !== "string" || !v.trim()) continue;
    cleaned[k] = v.trim();
  }
  if (!Object.keys(cleaned).length) throw invalid("native questions require at least one non-empty answer");
  const questions = ask?.question?.questions ?? [];
  for (const q of questions) {
    if (!cleaned[q.question]) throw invalid(`missing answer for question: ${q.question}`);
  }
  return cleaned;
}

function buildQuestionResponse(ask, answers) {
  const originalInput = ask?.question?.input && typeof ask.question.input === "object" && !Array.isArray(ask.question.input)
    ? ask.question.input
    : {};
  return { behavior: "allow", updatedInput: { ...originalInput, answers } };
}

// The refusal for a request of a run that ended: the engine closed it when the run ended (see transition()). `sent`: the
// run ended while the answer was on its way to the agent, so the agent got it but the engine records nothing.
export const endedError = (r, requestId, sent = false) => Object.assign(new Error(sent
  ? `run ${r.run} ended (${r.state}) while its answer to request ${requestId} was sent; the answer is not recorded`
  : `run ${r.run} ended (${r.state}); its request ${requestId} is closed and was not answered`), { code: "ENDED" });

// A target whose run ended while the answer was written reports it through `ended()` (the run record): its write left
// the record as it was, so the answer is neither recorded nor logged.
function refuseIfEnded(target, id, sent) {
  const ended = target.ended?.();
  if (ended) throw endedError(ended, id, sent);
}

// The answer word, checked before the target is looked up. `resolutionBy` "supervisor" (the Autopilot supervisor) never
// writes a grant, so only deny and once are accepted from it.
export function checkAnswer(answer, resolutionBy = "maintainer") {
  if (!PERMISSION_ANSWERS.includes(answer) && answer !== "answer") throw new Error(`answer is one of ${PERMISSION_ANSWERS.join(", ")}, answer`);
  if (resolutionBy === "supervisor" && answer !== "deny" && answer !== "once") throw invalid("the supervisor may only answer deny or once, never always or a question");
}

// The cleaned answers of a question, or null for an ordinary request. A question takes only `answer`; an ordinary
// request takes only deny, once or always.
export function answersFor(ask, answer, answers) {
  if (isQuestionAsk(ask)) {
    if (answer !== "answer") throw invalid("native questions require structured answers, not deny, once, or always");
    return validateQuestionAnswers(ask, answers);
  }
  if (answer === "answer") throw invalid("ordinary permission requests only accept deny, once, or always");
  return null;
}

// A patch to the ask of a request that is still pending, or null when it was answered or dropped meanwhile.
const askPatch = (rec, id, fn) => (rec.permissions?.[id] === "pending" && rec.asks?.[id] ? { asks: { ...rec.asks, [id]: fn(rec.asks[id]) } } : null);
const patchAsk = (target, id, fn) => target.merge((rec) => askPatch(rec, id, fn));

// The patch that settles a request: its decision recorded, its ask removed.
function settlePatch(rec, id, value) {
  const { [id]: _answered, ...asks } = rec.asks || {};
  return { permissions: { ...(rec.permissions || {}), [id]: value }, asks };
}

function responseFor(target, ask, a) {
  if (a.cleaned) return buildQuestionResponse(ask, a.cleaned);
  if (a.answer !== "deny" && a.entry?.decision !== "deny") return { behavior: "allow" };
  return { behavior: "deny", message: denialMessage(a.by, ask, target.denyTail, { supervisor: a.resolutionBy === "supervisor", reason: a.reason, note: a.note }) };
}

// Sends the response. A send that fails keeps the request pending and records `deliveryError { message, at }` on its ask
// (the board's question card shows it), so the maintainer can answer again. The error is then thrown on.
async function send(engine, target, id, response, backend) {
  try {
    await backend.respondToPermission(target.handle, id, response);
  } catch (e) {
    const deliveryError = { message: firstLine(e), at: new Date(engine.now()).toISOString() };
    patchAsk(target, id, (ask) => ({ ...ask, deliveryError }));
    throw e;
  }
}

// The reason and the grant id an answer records, when it has them.
const answerTail = (a, grant) => ({ ...(a.reason ? { reason: a.reason } : {}), ...(grant ? { grant: grant.id } : {}) });
const answersOf = (a) => (a.cleaned ? { answers: a.cleaned } : {});

// What the answer did to the request. An edited entry that denies or asks settles the request as deny or once, so the
// event, the stats and the board count that word and not `always`.
const EFFECTIVE = { deny: "deny", ask: "once" };
const effectiveAnswer = (a) => (a.answer === "always" && EFFECTIVE[a.entry?.decision]) || a.answer;

// Logs the `permission.answer` event and returns the answer's result.
function recordAnswer(engine, target, a, grant, queued) {
  const at = engine.now();
  const answer = effectiveAnswer(a);
  const timing = target.timed === false ? {} : { waitMs: waitMsOf(target.ask, at), resolution: `${a.resolutionBy}:${answer}` };
  engineState(engine).events.append({ kind: "permission.answer", ...target.event,
    rule: target.ask?.rule ?? null, tier: target.ask?.tier ?? null, held: target.ask?.held ?? null,
    request: a.id, answer, ...answersOf(a), by: a.by, subject: target.ask?.subject ?? null, ...timing, ...(queued ? { queued: true } : {}), ...answerTail(a, grant) }, at);
  return { ...target.result, request: a.id, answer, ...answersOf(a), grant, ...(queued ? { queued: true } : {}) };
}

// Keeps the answer on the run as its `pendingResume`; nothing is sent until a role slot is free.
function queueAnswer(engine, target, a, { decision, response, grant }) {
  target.queue.write({ requestId: a.id, answer: effectiveAnswer(a), decision, response, ...answersOf(a), by: a.by, at: new Date(engine.now()).toISOString(), ...answerTail(a, grant) });
  // The run ended before the write: it wrote nothing (the end closed the ask), so no answer is recorded.
  refuseIfEnded(target, a.id);
  return recordAnswer(engine, target, a, grant, true);
}

// Answers one pending request on `target`, an adapter with:
// - ask (the request's ask record), handle (the backend handle), merge(fn): runs fn({ permissions, asks, raw }) inside
//   the record's lock and writes the patch it returns ({ permissions?, asks?, ...extra }; null writes nothing).
// - event (fields after `kind` in the `permission.answer` event), result (fields before `request` in the result),
//   denyTail (the last sentence of a deny message), grant(ask, by) (writes the "always" grant, or returns null).
// - Optional: grantAfterSend (the grant is written after a good send, else before it), queue { due(), write(resume) }
//   (a user-wait-suspended run), settleExtra(raw) (more fields for the settling patch), timed (false: the event has no
//   waitMs and no resolution).
// opts: { by, backend, answers, reason, note, resolutionBy }.
function validateRepoEntry(entry, pattern, req) {
  if (entry.role === "*" || entry.until || req.kind !== "command" ||
      requestFromSubject(pattern).kind !== "command" || /^fetch |^command /.test(pattern) ||
      !unitsOf(req, {}).some((unit) => matches(entry.match, unit))) throw invalid("repo requires a command pattern, one role and no expiry");
}

const canEditEntry = ({ ask, run }, answer, opts) =>
  answer === "always" && Boolean(run) && !isQuestionAsk(ask) && ask?.held !== "intake-file" && ask?.held !== "admin-ask" && opts.resolutionBy !== "supervisor";

function editedEntry(target, answer, opts) {
  const { ask, run } = target;
  if (!canEditEntry(target, answer, opts)) throw invalid("entry flags require always on a worker permission");
  const { role = run.role, pattern = ask?.pattern, decision = "allow", scope = "local", until } = opts.entry;
  const req = requestFromSubject(ask?.subject, { provider: run.provider, rule: ask?.rule });
  const entry = { role, decision, scope, until, by: opts.by, match: scope === "repo" ? `command ${pattern}` : pattern };
  const errors = validateEntry(entry);
  if (errors.length) throw invalid(errors.join(", "));
  if (typeof pattern !== "string" || !pattern.trim() || !coversEntry({ role, decision, pattern }, run, req)) throw invalid("entry does not cover the request");
  if (scope === "repo") validateRepoEntry(entry, pattern, req);
  return entry;
}

function grantPlan(engine, target, answer, opts) {
  const { ask } = target;
  const entry = opts.entry ? editedEntry(target, answer, opts) : null;
  const adminAsk = ask?.held === "admin-ask";
  const blocked = (isUserAsk(ask) || adminAsk) && (!entry || entry.decision === "allow");
  const notice = blocked && answer === "always" ? { notice: adminAsk ? ADMIN_ASK_NOTICE : USER_ASK_NOTICE } : {};
  const wantsGrant = answer === "always" && (entry || ask?.pattern !== null) && !blocked;
  const write = () => entry ? engine.store.addPermissionEntry(entry) : target.grant(ask, opts.by);
  return { entry, notice, wantsGrant, write };
}

export async function answerTarget(engine, target, id, answer, opts) {
  const { by, backend, answers = null, note = null, resolutionBy = "maintainer" } = opts;
  const { ask } = target;
  if (ask?.held === "maintainer" && (answer === "always" || opts.entry || resolutionBy === "supervisor")) {
    throw invalid("Only the maintainer can allow this command once or deny it.");
  }
  const cleaned = answersFor(ask, answer, answers);
  // A question has no reason; a script-like command has no pattern (patternFor returns null): "always" is answered once.
  const reason = cleaned ? null : opts.reason ?? null;
  // A request held by the user's own `ask` (a local entry or a configured rule) is answered once: a grant would sit under the same ask.
  const { entry, notice, wantsGrant, write } = grantPlan(engine, target, answer, opts);
  let grant = wantsGrant && !target.grantAfterSend ? write() : null;
  const a = { id, answer, cleaned, by, reason, note, resolutionBy, entry };
  const response = responseFor(target, ask, a);
  const decision = response.behavior === "deny" ? "deny" : "approve";
  if (target.queue?.due()) return { ...queueAnswer(engine, target, a, { decision, response, grant }), ...notice };
  await send(engine, target, id, response, backend);
  if (wantsGrant && target.grantAfterSend) grant = write();
  // Merged inside the record's lock: a broker tick writing other requests meanwhile keeps them, and this answer.
  target.merge((rec) => ({ ...settlePatch(rec, id, decision), ...target.settleExtra?.(rec.raw) }));
  // The run ended while the answer was sent: the merge wrote nothing, so the record holds no answer and the log none.
  refuseIfEnded(target, id, true);
  const recorded = recordAnswer(engine, target, a, grant, false);
  return { ...recorded, ...notice };
}

// A request that the user's own `ask` (a local entry or a configured rule) holds. `held` may name another reason as well.
const isUserAsk = (ask) => ask?.held === "user-ask" || ask?.userAsk === true;
const USER_ASK_NOTICE = "Answered once: your own ask entry or rule still asks next time, so no grant was written. Remove or change that entry to stop the question.";
const ADMIN_ASK_NOTICE = "Answered once: this admin command always asks the maintainer, so no grant was written.";
