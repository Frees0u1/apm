// Decision requests, decisions/ (03 section 3.5). The engine asks for a judgment only when a rule says so (a run
// lost or ended without a report past its retry budget, a needs-user report, ...). A request is short and
// self-contained, names its options, and is answered with `apm-flow decide <id> <option> [--note ...]` by the overseer
// agent or the maintainer. The engine applies the answer; it never guesses.
import fs from "node:fs";
import path from "node:path";
import { appendEvent, DECISIONS, fileKey, locked, readJson, readRecords, writeJson } from "./store.mjs";

const MUTEX = "decisions.lock";
const OPTION = /^[A-Za-z][\w-]{0,31}$/;
const fileOf = (dir, id) => path.join(dir, DECISIONS, `${fileKey(id)}.json`);

export const allDecisions = (dir) => readRecords(dir, DECISIONS).sort((a, b) => a.seq - b.seq);
export const openDecisions = (dir) => allDecisions(dir).filter((d) => d.status === "open");
export const readDecision = (dir, id) => readJson(fileOf(dir, id), null);

// Opens a request { key, question, options: [{id, label}], ref?, run? }. `key` names the situation (e.g.
// `run:<id>:lost`): while a request with the same key is open, no second one is made. Returns { created, decision }.
export function requestDecision(dir, req, now = Date.now()) {
  if (!req.key) throw new Error("a decision request needs a key");
  if (!String(req.question || "").trim()) throw new Error("a decision request needs a question");
  const options = req.options || [];
  if (options.length < 2) throw new Error("a decision request needs at least two options");
  for (const o of options) if (!OPTION.test(o.id || "")) throw new Error(`option id "${o.id}": a letter, then up to 31 letters, digits, _ or -`);
  if (new Set(options.map((o) => o.id.toLowerCase())).size !== options.length) throw new Error("option ids must differ");
  return locked(dir, MUTEX, () => {
    const all = allDecisions(dir);
    const open = all.find((d) => d.status === "open" && d.key === req.key);
    if (open) return { created: false, decision: open };
    const seq = all.reduce((m, d) => Math.max(m, d.seq || 0), 0) + 1;
    const decision = {
      id: `d-${seq}`, seq, key: req.key, question: req.question.trim(), options, ref: req.ref ?? null, run: req.run ?? null,
      ...(req.kind ? { kind: req.kind } : {}),
      ...(req.maintainerOnly ? { maintainerOnly: true } : {}),
      ...(req.priorAgentId !== undefined ? { priorAgentId: req.priorAgentId } : {}),
      ...(req.reasonCode ? { reasonCode: req.reasonCode } : {}),
      ...(req.context ? { context: req.context } : {}),
      notifyOverseer: req.maintainerOnly ? false : req.notifyOverseer !== false,
      status: "open", at: new Date(now).toISOString(), answer: null,
    };
    fs.mkdirSync(path.join(dir, DECISIONS), { recursive: true });
    writeJson(fileOf(dir, decision.id), decision);
    appendEvent(dir, { kind: "decision", id: decision.id, key: decision.key, run: decision.run }, now);
    return { created: true, decision };
  });
}

// The brief the engine sends the overseer (or prints): one paragraph, the options and the command.
export const describeDecision = (d) =>
  `Decision ${d.id}: ${d.question} Options: ${d.options.map((o) => `${o.id} ${o.label}`).join(", ")}. Answer with \`apm-flow decide ${d.id} <${d.options.map((o) => o.id).join("|")}> [--note ...]\`.`;

// Answers an open decision. Option ids match case-insensitively. Throws on an unknown id, an answered decision or an
// option it does not offer.
export function decide(dir, id, option, { note = null, by = null, fromAgent = false, now = Date.now() } = {}) {
  return locked(dir, MUTEX, () => {
    const d = readDecision(dir, id);
    if (!d) throw Object.assign(new Error(`no decision ${id}`), { code: "NO_DECISION" });
    if (d.status !== "open") throw Object.assign(new Error(`decision ${id} is already ${d.status} (${d.answer?.option ?? "-"})`), { code: "ANSWERED" });
    if (d.maintainerOnly && fromAgent) {
      throw Object.assign(new Error(`decision ${id} is maintainer-only and cannot be answered by an agent`), { code: "MAINTAINER_ONLY" });
    }
    const o = d.options.find((x) => x.id.toLowerCase() === String(option || "").toLowerCase());
    if (!o) throw Object.assign(new Error(`decision ${id} offers ${d.options.map((x) => x.id).join(", ")}, not ${option}`), { code: "BAD_OPTION" });
    const next = { ...d, status: "answered", answer: { option: o.id, note: note || null, by, ...(fromAgent ? { fromAgent: true } : {}), at: new Date(now).toISOString(), applied: null } };
    writeJson(fileOf(dir, id), next);
    appendEvent(dir, { kind: "decision.answer", id, option: o.id, by, ...(note ? { note } : {}) }, now);
    return next;
  });
}

// Marks an answer as applied by the engine (so it is applied once).
export function markApplied(dir, id, what, now = Date.now()) {
  return locked(dir, MUTEX, () => {
    const d = readDecision(dir, id);
    if (!d?.answer) return null;
    const next = { ...d, status: "applied", answer: { ...d.answer, applied: { what, at: new Date(now).toISOString() } } };
    writeJson(fileOf(dir, id), next);
    appendEvent(dir, { kind: "decision.applied", id, what }, now);
    return next;
  });
}

export function dismissRunQuotaDecisions(dir, run, reason, now = Date.now(), keys = [`run:${run}:quota:`]) {
  return locked(dir, MUTEX, () => {
    const dismissed = [];
    for (const decision of allDecisions(dir).filter((item) => item.status === "open" && item.run === run && keys.some((k) => item.key?.startsWith(k)))) {
      writeJson(fileOf(dir, decision.id), { ...decision, status: "dismissed", dismissed: { reason, at: new Date(now).toISOString() } });
      dismissed.push(decision.id);
    }
    if (dismissed.length) appendEvent(dir, { kind: "decision.dismissed", ids: dismissed, run, reason }, now);
    return dismissed;
  });
}

export const answeredDecisions = (dir) => allDecisions(dir).filter((d) => d.status === "answered");

// One-time state migration for decisions written before Resume/Restart replaced A/B/C. Runtime routing handles only
// the current schema; the migration preserves unanswered maintainer choices without keeping legacy branches alive.
export function migrateLegacyDecisions(dir, now = Date.now()) {
  return locked(dir, MUTEX, () => {
    const changed = [];
    for (const decision of allDecisions(dir)) {
      const ids = (decision.options ?? []).map((option) => option.id.toLowerCase());
      if (!ids.some((id) => ["a", "b", "c"].includes(id)) || ids.some((id) => ["resume", "restart"].includes(id))) continue;
      const options = [{ id: "resume", label: "Resume this agent" }, { id: "restart", label: "Restart with a new agent" }];
      let next;
      const answer = decision.answer?.option?.toLowerCase();
      if (decision.status === "answered" && answer === "a") {
        next = { ...decision, options, answer: { ...decision.answer, option: "resume" } };
      } else if (decision.status === "answered" && answer === "c") {
        next = { ...decision, status: "dismissed", dismissed: { reason: "dropped by maintainer before decision migration", at: new Date(now).toISOString() } };
      } else if (decision.status === "answered" && answer === "b") {
        next = { ...decision, status: "open", options, answer: null, question: `${decision.question} Your prior answer requested maintainer input; choose how to continue.` };
      } else if (decision.status === "open") {
        next = { ...decision, options, question: `${decision.question} Choose how to continue.` };
      } else continue;
      writeJson(fileOf(dir, decision.id), next);
      changed.push(decision.id);
    }
    if (changed.length) appendEvent(dir, { kind: "decision.migrated", ids: changed }, now);
    return changed;
  });
}

// Records that the open decisions `ids` were sent to the overseer agent `agentId` (engine/overseer.mjs), so each brief
// goes out once per agent. Returns the ids marked.
export function markBriefed(dir, ids, agentId, now = Date.now()) {
  return locked(dir, MUTEX, () => {
    const done = [];
    for (const id of ids) {
      const d = readDecision(dir, id);
      if (!d || d.status !== "open") continue;
      writeJson(fileOf(dir, id), { ...d, briefed: { agentId, at: new Date(now).toISOString() } });
      done.push(id);
    }
    if (done.length) appendEvent(dir, { kind: "decision.briefed", ids: done, agentId }, now);
    return done;
  });
}
