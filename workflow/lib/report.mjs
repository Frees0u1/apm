// The report envelope every worker ends with, and the routing table the engine applies to it. Spec:
// workflow/spec/report.md. The engine collects the block (last message, then the outbox), records it on the run,
// publishes it (publisher.mjs) and routes it by `next` (engine/tick.mjs); no agent posts or records a report.
import { hasMarker } from "../../shared/markers.mjs";
import { isTrustedActor, marker } from "./protocol.mjs";
import { SIGNALS, TARGET_KIND } from "./engine/subscription.mjs";

export const FENCE = "apm-report";
export const REPORT_MARKER = marker("report");
export const SUMMARY_MAX = 120;

const MAINTAINER = (what) => ({ next: "maintainer", action: `A run signal: the supervisor passes \`needs\` to the maintainer verbatim (${what}); the issue keeps its current phase label while the ask card is open.` });
const RETRY = { next: "retry", action: "The target stalls with a `stalled` decision: the engine starts no new agent by itself, and a fresh run of the role is the maintainer's `retry`." };
const READY = { next: "dispatch", action: "The child issues are ready work: the engine starts them as capacity allows." };

// role -> status -> { next, action }. `next` is fixed by the status; the action is what the engine does with it.
export const ROUTES = {
  implementer: {
    "awaiting-approval": { next: "verify", action: "The engine records the report's `head` as the issue's handover head (where the next incremental self-review starts; without one, the head the verifier then checks) and starts a verifier on the PR once the head's checks are green (none while they are red or running)." },
    "design-review": { next: "maintainer", action: "A run signal: the design draft PR waits for the maintainer." },
    split: { ...READY, action: `${READY.action} The parent is a tracker: once it has no open PR, the engine archives its implementer session and removes the binding.` },
    "needs-user": MAINTAINER("implementation question"),
    failed: { next: "retry", action: "The engine records a stall for the issue: its bound implementer session stays, no agent is created; the maintainer's next comment on the issue or its PR lifts the stall and goes to the same session." },
  },
  verifier: {
    pass: { next: "maintainer", action: "The publisher posts the report on the PR and sets `Verdict:Pass` for the head it checked; a run signal tells the maintainer the PR is ready for approval. Once the maintainer approves that head and its checks are green, the engine merges it." },
    fail: { next: "implementer", action: "The publisher posts the report on the PR and sets `Verdict:Fail`; the engine sends a revise turn about the checked head to the issue's bound implementer session, which fixes every blocking item and nit in that report." },
    "needs-user": MAINTAINER("the verdict needs a decision"),
    failed: RETRY,
  },
  planner: {
    planned: { next: "dispatch", action: "The publisher posts the plan on the issue (`<!-- apm:plan -->`) and sets its Size label; the plan gate then lets an implementer start on it. A plan of the largest size is a tracker: the publisher files the children its plan names in the parent's state, and its child issues are ready work, and no implementer starts on the parent." },
    "needs-user": MAINTAINER("scope decision"),
    failed: RETRY,
  },
  reviewer: {
    reviewed: { next: "review", action: "The engine records the findings; once every reviewer the plan asked for has reported on the PR's first head (or the maintainer approved the current head), it sends all findings in one review-fix turn to the issue's bound implementer, which addresses every one. Until then no verifier starts." },
    failed: { next: "review", action: "The review is missing at once: a stall until the maintainer answers `retry` (another attempt on a provider not tried yet) or approves the current head, which skips it." },
  },
  setup: {
    ready: { next: "none", action: "Nothing: the engine goes on." },
    "needs-user": { next: "maintainer", action: "A run signal: the supervisor passes `needs` to the maintainer verbatim." },
    failed: { next: "maintainer", action: "A run signal: setup failed, with the summary, for the maintainer." },
  },
};
export const ROLES = Object.keys(ROUTES);
export const NEXTS = [...new Set(Object.values(ROUTES).flatMap((r) => Object.values(r).map((x) => x.next)))];
const KEYS = ["v", "role", "issue", "pr", "status", "next", "needs", "summary"];
// The verifier's `head`: the PR head commit it checked, so its verdict labels that commit only (workflow/lib/verdict.mjs).
// Required on its pass and fail, allowed on its other statuses. The implementer's optional `head`: the PR head it handed
// over, which the engine records as the issue's handover head. No other role has it.
// The optional `run`: the id of the engine run that wrote the report (the launcher names it in the prompt), so a report
// is matched to its run and concurrent or back-to-back runs of one role are told apart. Any role may carry it.
// The reviewer's `focus` (its part of the plan) and `findings` ([{ file, line, scenario, suggestion }]: findings only, no
// severity or fix verdict; the implementer addresses every one). Only the reviewer has them.
// The decision card of a needs-user report (implementer, planner, verifier): `options` ([{ id, label, does }], 2-6, ids
// A-F) and `recommend` (the id of one option). `needs` stays the one-line question.
// An option may also carry `pros` and `cons` (1-3 short strings each), and the report `recommendWhy` (the decisive
// trade-off behind `recommend`). The engine stores them on the decision card.
// The optional `sameAs` (an implementer's or verifier's needs-user report): the id of an open ask card on the same PR
// or issue that holds the same question. The engine opens no second card and one answer settles both.
// The implementer's optional `findingResults` ([{ id, status: "fixed" | "rejected", reason? }]): its answer for each
// finding ID the engine sent (`<run>:f<n>` reviewer finding, `<run>:b<n>` verifier Blocking item). Only on its
// `awaiting-approval` and `design-review` reports. The engine records each answer on the source run record.
const OPTIONAL = ["head", "run", "focus", "findings", "findingResults", "options", "recommend", "recommendWhy", "subscribe", "sameAs"];
export const FINDING_RESULT_STATUSES = ["fixed", "rejected"];
export const FINDING_RESULT_ID = /^[\w.:-]+:[fb][1-9]\d*$/;
const FINDING_RESULT_KEYS = ["id", "status", "reason"];
export const allowsFindingResults = (r) => r?.role === "implementer" && (r.status === "awaiting-approval" || r.status === "design-review");
export const SAME_AS_ROLES = ["implementer", "verifier"];
export const SAME_AS = /^d-\d+$/;
const allowsSameAs = (r) => SAME_AS_ROLES.includes(r?.role) && r.status === "needs-user";
const REVIEWER_KEYS = ["focus", "findings"];
export const OPTION_ROLES = ["implementer", "planner", "verifier"];
export const OPTION_IDS = ["A", "B", "C", "D", "E", "F"];
export const OPTION_ID = /^[A-F]$/;
export const OPTIONS_MIN = 2;
export const OPTIONS_MAX = 6;
const OPTION_KEYS = ["id", "label", "does"];
const OPTION_LISTS = ["pros", "cons"];
export const TRADEOFFS_MAX = 3;
const tradeoffs = (v) => Array.isArray(v) && v.length >= 1 && v.length <= TRADEOFFS_MAX && v.every(str);
// An implementer's option may also carry `subscribe` { signal, target }: picking it makes the engine register that wait
// instead of waking the implementer (workflow/spec/report.md).
const SUBSCRIBE_KEYS = ["signal", "target"];
export const validSubscribe = (s) => {
  if (!s || typeof s !== "object" || Array.isArray(s) || Object.keys(s).some((k) => !SUBSCRIBE_KEYS.includes(k)) || !SIGNALS.includes(s.signal)) return false;
  return TARGET_KIND[s.signal] ? Number.isInteger(s.target) && s.target > 0 : s.target == null;
};
// A planner's or implementer's option may carry `allows` { pattern, run: "resume" }: picking it lets the run that the
// answer starts run the one command that matches `pattern`, without a second permission card (workflow/spec/permissions.md,
// "Decision grants"). It excludes `subscribe`: a wait starts no run.
export const ALLOWS_ROLES = ["implementer", "planner"];
export const ALLOWS_RUN = "resume";
export const ALLOWS_PATTERN_MAX = 160;
const ALLOWS_KEYS = ["pattern", "run"];
// The command word is literal, and the whole pattern is printable ASCII. The broker matches a pattern as a glob (`*`, `?`,
// `[…]`, `{a,b}`, `+(…)`), so a first word with glob syntax (`*`, `?? x`, `{rm,ls} x`, `+([a-z]) x`) would match many command
// names. Control, bidi and zero-width characters would show the maintainer another command than the one that is matched.
export const ALLOWS_PATTERN = /^[A-Za-z0-9._/:=%@+-]+(?: [ -~]*[!-~])?$/;
export const validAllows = (a) =>
  Boolean(a) && typeof a === "object" && !Array.isArray(a) && Object.keys(a).length === ALLOWS_KEYS.length && ALLOWS_KEYS.every((k) => k in a) &&
  typeof a.pattern === "string" && a.pattern.length <= ALLOWS_PATTERN_MAX && ALLOWS_PATTERN.test(a.pattern) && a.run === ALLOWS_RUN;
// A `failed` report of a planner, reviewer or verifier may carry a top-level `subscribe`: "I cannot finish until X; run
// this role again then". The engine stores it as a wait on the run instead of a stall (engine/waits.mjs).
export const SUBSCRIBE_ROLES = ["planner", "reviewer", "verifier"];
const allowsSubscribe = (r) => SUBSCRIBE_ROLES.includes(r?.role) && r.status === "failed";
const allowsOptions = (r) => OPTION_ROLES.includes(r?.role) && r.status === "needs-user";
export const RUN_ID = /^[\w.:-]{1,64}$/;
export const HEAD_STATUSES = ["pass", "fail", "needs-user"];
const SHA = /^[0-9a-f]{40}$/;
export const needsHead = (r) => (r?.role === "verifier" && HEAD_STATUSES.includes(r.status)) || (r?.role === "reviewer" && r.status === "reviewed");
export const HEAD_ROLES = ["verifier", "implementer", "reviewer"];
const FINDING_KEYS = ["file", "line", "scenario", "suggestion"];
const str = (v) => typeof v === "string" && v.trim().length > 0;
export function findingErrors(findings) {
  if (!Array.isArray(findings)) return ["findings is a list of { file, line, scenario, suggestion } (empty when there are none)"];
  return findings.flatMap((f, i) =>
    !f || typeof f !== "object" || Array.isArray(f) || !str(f.file) || !str(f.scenario) || !str(f.suggestion) || !(f.line == null || (Number.isInteger(f.line) && f.line > 0)) || Object.keys(f).some((k) => !FINDING_KEYS.includes(k))
      ? [`findings[${i}] is { file, line (a positive integer or null), scenario, suggestion }`]
      : [],
  );
}

export function findingResultErrors(r) {
  if (!allowsFindingResults(r)) return ["findingResults is only on an awaiting-approval or design-review report of the implementer"];
  const list = r.findingResults;
  if (!Array.isArray(list)) return ["findingResults is a list of { id, status (fixed or rejected), reason }"];
  const errors = [];
  const seen = new Set();
  list.forEach((x, i) => {
    if (!x || typeof x !== "object" || Array.isArray(x) || Object.keys(x).some((k) => !FINDING_RESULT_KEYS.includes(k)) || typeof x.id !== "string" || !FINDING_RESULT_ID.test(x.id) || !FINDING_RESULT_STATUSES.includes(x.status)) errors.push(`findingResults[${i}] is { id (<run>:f<n> or <run>:b<n>), status (${FINDING_RESULT_STATUSES.join(" or ")}), reason }`);
    else if ("reason" in x && typeof x.reason !== "string") errors.push(`findingResults[${i}].reason is a string`);
    else if (x.status === "rejected" && !str(x.reason)) errors.push(`findingResults[${i}] needs a non-empty reason when its status is rejected`);
    else if (seen.has(x.id)) errors.push(`findingResults[${i}] repeats id ${x.id}`);
    else seen.add(x.id);
  });
  return errors;
}

export function optionErrors(r) {
  const errors = [];
  if (!allowsOptions(r)) {
    const stray = ["options", "recommend", "recommendWhy"].filter((k) => k in r);
    return stray.length ? [`${stray.join(" and ")} only on a needs-user report of the implementer, the planner or the verifier`] : [];
  }
  const ids = [];
  if ("options" in r) {
    const o = r.options;
    if (!Array.isArray(o) || o.length < OPTIONS_MIN || o.length > OPTIONS_MAX) errors.push(`options is a list of ${OPTIONS_MIN}-${OPTIONS_MAX} { id, label, does }`);
    else
      o.forEach((x, i) => {
        if (!x || typeof x !== "object" || Array.isArray(x) || OPTION_KEYS.some((k) => !str(x[k])) || Object.keys(x).some((k) => !OPTION_KEYS.includes(k) && !OPTION_LISTS.includes(k) && !(k === "subscribe" && OPTION_ROLES.includes(r.role)) && !(k === "allows" && ALLOWS_ROLES.includes(r.role))) || !OPTION_ID.test(x.id)) errors.push(`options[${i}] is { id (A-F), label, does }, all non-empty strings, and optionally pros, cons, subscribe and allows`);
        else if (OPTION_LISTS.some((k) => k in x && !tradeoffs(x[k]))) errors.push(`options[${i}].pros and .cons are lists of 1-${TRADEOFFS_MAX} non-empty strings`);
        else if ("subscribe" in x && !validSubscribe(x.subscribe)) errors.push(`options[${i}].subscribe is { signal (${SIGNALS.join(", ")}), target }: a positive integer target, none for main-green`);
        else if ("allows" in x && !validAllows(x.allows)) errors.push(`options[${i}].allows is { pattern (one command line of printable ASCII, at most ${ALLOWS_PATTERN_MAX} characters, a first word with no glob syntax), run: "${ALLOWS_RUN}" }`);
        else if ("allows" in x && "subscribe" in x) errors.push(`options[${i}] cannot carry both allows and subscribe: a wait starts no run`);
        else if (ids.includes(x.id)) errors.push(`options[${i}] repeats id ${x.id}`);
        else ids.push(x.id);
      });
  }
  if ("recommend" in r) {
    if (!("options" in r)) errors.push("recommend needs options");
    else if (typeof r.recommend !== "string" || !ids.includes(r.recommend)) errors.push("recommend is the id of one of the options");
  }
  if ("recommendWhy" in r) {
    if (!("recommend" in r)) errors.push("recommendWhy needs recommend");
    else if (!str(r.recommendWhy)) errors.push("recommendWhy is a non-empty string");
  }
  return errors;
}

// What the engine does when a report is missing or invalid (workflow/spec/engine.md, "Delivery").
export const MISSING = {
  resend: { next: "resend", action: "The engine re-asks the agent for its block (at most twice), naming the outbox file." },
  stuck: { next: "no_report", action: "The run is `no_report`, with the sources checked. An implementer's issue stalls (the same session keeps it, never a new agent); another role is retried within the budget, else its target stalls with a `stalled` decision." },
};

const isNum = (v) => v === null || (Number.isInteger(v) && v > 0);

export function validateReport(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return ["the block is not a JSON object"];
  const errors = [];
  const extra = Object.keys(r).filter((k) => !KEYS.includes(k) && !OPTIONAL.includes(k));
  if (extra.length) errors.push(`unknown keys: ${extra.join(", ")}`);
  const missing = KEYS.filter((k) => !(k in r));
  if (missing.length) errors.push(`missing keys: ${missing.join(", ")}`);
  if (r.v !== 1) errors.push("v must be 1");
  const routes = ROUTES[r.role];
  if (!routes) errors.push(`role must be one of ${ROLES.join(", ")}`);
  else if (!routes[r.status]) errors.push(`status for ${r.role} must be one of ${Object.keys(routes).join(", ")}`);
  else if (r.next !== routes[r.status].next) errors.push(`next for ${r.role} ${r.status} must be ${routes[r.status].next}`);
  if (!isNum(r.issue) || !isNum(r.pr)) errors.push("issue and pr are positive integers or null");
  if (r.issue === null && r.pr === null && r.role !== "setup") errors.push("issue or pr is required");
  if (r.status === "needs-user" ? typeof r.needs !== "string" || !r.needs.trim() : r.needs !== null) errors.push("needs is the maintainer question when status is needs-user, otherwise null");
  if (typeof r.summary !== "string" || !r.summary.trim() || r.summary.length > SUMMARY_MAX || /\n/.test(r.summary)) errors.push(`summary is one line of 1-${SUMMARY_MAX} characters`);
  if ("run" in r && (typeof r.run !== "string" || !RUN_ID.test(r.run))) errors.push("run is the run id: 1-64 letters, digits, . : _ -");
  if ("head" in r && !HEAD_ROLES.includes(r.role)) errors.push("head is only for the verifier, the implementer and the reviewer");
  else if ("head" in r ? typeof r.head !== "string" || !SHA.test(r.head) : needsHead(r)) errors.push("head is the full SHA of the PR head commit the verifier checked, the implementer handed over or the reviewer reviewed (lowercase hex)");
  if (r.role !== "reviewer") {
    const stray = REVIEWER_KEYS.filter((k) => k in r);
    if (stray.length) errors.push(`${stray.join(" and ")} only for the reviewer`);
  } else {
    if ("focus" in r && typeof r.focus !== "string") errors.push("focus is the reviewer's focus from the plan");
    if (r.status === "reviewed" || "findings" in r) errors.push(...findingErrors(r.findings));
  }
  if ("findingResults" in r) errors.push(...findingResultErrors(r));
  errors.push(...optionErrors(r));
  if ("sameAs" in r) {
    if (!allowsSameAs(r)) errors.push("sameAs is only on a needs-user report of the implementer or the verifier");
    else if (typeof r.sameAs !== "string" || !SAME_AS.test(r.sameAs)) errors.push("sameAs is the id of an open decision card, such as d-12");
  }
  if ("subscribe" in r) {
    if (!allowsSubscribe(r)) errors.push("subscribe is only on a failed report of the planner, the reviewer or the verifier");
    else if (!validSubscribe(r.subscribe)) errors.push(`subscribe is { signal (${SIGNALS.join(", ")}), target }: a positive integer target, none for main-green`);
  }
  return errors;
}

// A null or empty findingResults is none, and so is a null reason on an entry (Codex's strict schema makes every key
// required). Returns the fragment to spread into the report. Anything else stays as given, for validateReport to refuse.
function cleanFindingResults(list) {
  if (list == null || (Array.isArray(list) && !list.length)) return {};
  if (!Array.isArray(list)) return { findingResults: list };
  const clean = (x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).filter(([k, v]) => !(k === "reason" && (v === null || v === "")))) : x);
  return { findingResults: list.map(clean) };
}

// What `report parse` derives instead of rejecting: a missing `v` is 1, a missing `next` follows from role and status.
// A `next` that is given still has to match. The publisher posts the completed block, so strict readers parse it.
export function completeReport(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return r;
  const route = ROUTES[r.role]?.[r.status];
  const { head, focus, findings, findingResults, options, recommend, recommendWhy, subscribe, sameAs, ...rest } = r;
  const results = cleanFindingResults(findingResults);
  // A null head, focus, findings, options, recommend or recommendWhy (Codex's strict schema makes every key required) is
  // none, and so is an empty options list or recommend string, which Codex may send instead of null. The same holds for an
  // option's null or empty subscribe, pros and cons.
  const set = (k, v) => (v === null || v === undefined || (k === "options" && Array.isArray(v) && !v.length) || ((k === "recommend" || k === "recommendWhy") && v === "") ? {} : { [k]: v });
  const absent = (k, v) => v == null || (k === "subscribe" || k === "allows" ? false : Array.isArray(v) ? !v.length : v === "");
  const cleanOption = (o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.fromEntries(Object.entries(o).filter(([k, v]) => !(["subscribe", "allows", ...OPTION_LISTS].includes(k) && absent(k, v)))) : o);
  return { v: 1, ...(route ? { next: route.next } : {}), ...rest, ...set("head", head), ...set("focus", focus), ...set("findings", findings), ...results, ...set("options", Array.isArray(options) ? options.map(cleanOption) : options), ...set("recommend", recommend), ...set("recommendWhy", recommendWhy), ...set("subscribe", subscribe), ...(sameAs === null || sameAs === undefined || sameAs === "" ? {} : { sameAs }) };
}

// A valid block to fill in, for `apm-flow report template`. A verifier's pass or fail carries `head`: the given SHA,
// else a placeholder to replace (validated as if filled in).
export const HEAD_PLACEHOLDER = "<the full SHA of the PR head you checked>";
export function reportTemplate(role, status, { issue = null, pr = null, head = null } = {}) {
  const route = ROUTES[role]?.[status];
  if (!route) throw new Error(ROUTES[role] ? `status for ${role} must be one of ${Object.keys(ROUTES[role]).join(", ")}` : `role must be one of ${ROLES.join(", ")}`);
  const r = { v: 1, role, issue, pr, status, next: route.next, needs: status === "needs-user" ? "<the question for the maintainer>" : null, summary: "<one line: what happened>" };
  if (head !== null && !HEAD_ROLES.includes(role)) throw new Error("--head is only for the verifier, the implementer and the reviewer");
  if (head !== null || needsHead(r)) r.head = head ?? HEAD_PLACEHOLDER;
  if (role === "reviewer" && status === "reviewed") r.findings = [];
  const errors = validateReport(r.head === HEAD_PLACEHOLDER ? { ...r, head: "0".repeat(40) } : r);
  if (errors.length) throw new Error(errors.join("; "));
  return "```" + FENCE + "\n" + JSON.stringify(r, null, 2) + "\n```";
}

// The last ```apm-report block in the text counts. Earlier blocks (quoted examples, transcripts) and trailing
// provider output (Codex prints usage lines after the final message) are ignored; CRLF line ends are accepted.
export function extractReport(text, { lenient = false } = {}) {
  const source = String(text || "").replace(/\r\n?/g, "\n");
  const blocks = [...source.matchAll(new RegExp("```" + FENCE + "[ \\t]*\\n([\\s\\S]*?)\\n?```", "g"))];
  // Lenient (the engine): a message that is only the JSON envelope counts too, as Codex answers under outputSchema.
  const bare = lenient && !blocks.length && /^\{[\s\S]*\}$/.test(source.trim()) ? source.trim() : null;
  if (!blocks.length && !bare) return { report: null, errors: [`no \`\`\`${FENCE} block`] };
  let report;
  try {
    report = JSON.parse(bare ?? blocks.at(-1)[1]);
    if (lenient) report = completeReport(report);
  } catch (e) {
    return { report: null, errors: [`the block is not valid JSON: ${e.message}`] };
  }
  const errors = validateReport(report);
  return { report: errors.length ? null : report, errors };
}

// The message with `run` set in its last apm-report block. A block that already names another run
// is an error: the message belongs to a different run. Text without a parseable block is returned unchanged, so
// extractReport reports what is wrong with it.
export function withRun(text, run) {
  const source = String(text || "").replace(/\r\n?/g, "\n");
  const last = [...source.matchAll(new RegExp("```" + FENCE + "[ \\t]*\\n([\\s\\S]*?)\\n?```", "g"))].at(-1);
  if (!last) return source;
  let r;
  try {
    r = JSON.parse(last[1]);
  } catch {
    return source;
  }
  if (!r || typeof r !== "object" || Array.isArray(r)) return source;
  if (r.run !== undefined && r.run !== run) throw new Error(`the block names run ${r.run}, but this run is ${run}`);
  const block = "```" + FENCE + "\n" + JSON.stringify({ ...r, run }, null, 2) + "\n```";
  return source.slice(0, last.index) + block + source.slice(last.index + last[0].length);
}

// The message with its last apm-report block replaced by `report` (the validated, completed report), so what is posted
// is exactly what strict readers parse. Text without a block gets the block appended.
export function replaceBlock(text, report) {
  const source = String(text || "").replace(/\r\n?/g, "\n");
  const block = "```" + FENCE + "\n" + JSON.stringify(report, null, 2) + "\n```";
  const last = [...source.matchAll(new RegExp("```" + FENCE + "[ \\t]*\\n[\\s\\S]*?\\n?```", "g"))].at(-1);
  if (!last) return `${source.trimEnd()}\n\n${block}`.trimStart();
  return source.slice(0, last.index) + block + source.slice(last.index + last[0].length);
}

// The text up to and including the closing fence of the last block, without provider output after it.
export function reportText(text) {
  const source = String(text || "").replace(/\r\n?/g, "\n");
  const last = [...source.matchAll(new RegExp("```" + FENCE + "[ \\t]*\\n[\\s\\S]*?\\n?```", "g"))].at(-1);
  return last ? source.slice(0, last.index + last[0].length) : source;
}

// The text before the last apm-report block, or "" when there is none.
export function reportDetails(text) {
  const source = String(text || "").replace(/\r\n?/g, "\n");
  const last = [...source.matchAll(new RegExp("```" + FENCE + "[ \\t]*\\n[\\s\\S]*?\\n?```", "g"))].at(-1);
  return last ? source.slice(0, last.index) : "";
}

const ref = (r) => (r.issue ? `#${r.issue}` : r.pr ? `PR #${r.pr}` : "setup");
// One line for the supervisor: `#12 implementer awaiting-approval -> verify`.
export const formatLine = (r) => `${ref(r)} ${r.role} ${r.status} -> ${r.next}${r.needs ? ` · needs: ${r.needs.replace(/\s+/g, " ")}` : ""}`;
// A follow-up run's result is no envelope (follow-ups.mjs): it has no route.
export const routeOf = (r) => ROUTES[r.role]?.[r.status];

// The comment that carries the report on GitHub: the marker, then the agent's message (details first, block last).
// Local file links (an agent's inline images are file:// attachments on its machine) never render on GitHub and leak a
// path: an image becomes a short note, a link keeps its text, a bare URL goes.
const cleanLinks = (s) =>
  s
    .replace(/!\[[^\]]*\]\(\s*file:\/\/[^)]*\)/gi, "(local image not published)")
    .replace(/\[([^\]]*)\]\(\s*file:\/\/[^)]*\)/gi, "$1")
    .replace(/<?file:\/\/[^\s)>\]"'`]*>?/gi, "(local path not published)");

// Prose only: fenced code blocks (the apm-report and apm-plan blocks among them, which stay byte for byte so strict
// readers parse them) and inline code spans are quoted text and are left as written.
export function stripLocalLinks(text) {
  const source = String(text);
  let out = "";
  let at = 0;
  for (const m of source.matchAll(/```[\s\S]*?```|`[^`\n]*`/g)) {
    out += cleanLinks(source.slice(at, m.index)) + m[0];
    at = m.index + m[0].length;
  }
  return out + cleanLinks(source.slice(at));
}

// The report with local links taken out of its string fields (summary, needs, findings), as the block is posted as JSON.
export function stripReportLinks(value) {
  if (typeof value === "string") return cleanLinks(value);
  if (Array.isArray(value)) return value.map(stripReportLinks);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, stripReportLinks(v)]));
  return value;
}

export const reportComment = (text) => `${REPORT_MARKER}\n${stripLocalLinks(String(text).trim())}\n`;
export const isReportComment = (body = "") => hasMarker(body, "report");
// Reports count only from a maintainer's login, or with identity: app the App's bot login; anyone else could forge one.
export const trustedReport = (item, config) => isReportComment(item.body) && isTrustedActor(item.login, item.bot, config);

// The report text of one agent run among comment items ({ body, login, bot, at }), or "" when there is none.
// Only trusted reports posted at or after `since` (ISO time; a second of slack) count, so an earlier run's report on the
// same issue is never read as this run's. With `role`, only that role's reports. With `run`, a report that names another
// run is skipped; one without a run (posted before runIds existed) falls back to the time and role filters. When no
// valid report matches, the newest invalid block in the window is returned, so a malformed report is "invalid", not "missing".
export function selectReportItem(items, config, { role = null, since = null, run = null } = {}) {
  const from = since ? Date.parse(since) - 1000 : null;
  const inWindow = items
    .filter((i) => trustedReport(i, config) && (from === null || Number.isNaN(from) || Date.parse(i.at) >= from))
    .sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
  const parsed = inWindow.map((i) => ({ i, ...extractReport(i.body, { lenient: true }) }));
  const match = parsed.filter((x) => x.report && (!role || x.report.role === role) && (!run || !x.report.run || x.report.run === run));
  if (match.length) {
    // A report that names this run beats a legacy one posted later.
    const named = match.filter((x) => run && x.report.run === run);
    return (named.length ? named : match).at(-1).i;
  }
  // A malformed block that names another role or run is not this agent's.
  const mine = (b) => {
    const named = /"role"\s*:\s*"([^"]*)"/.exec(b)?.[1];
    const ran = /"run"\s*:\s*"([^"]*)"/.exec(b)?.[1];
    return !(role && named && named !== role) && !(run && ran && ran !== run);
  };
  return parsed.filter((x) => !x.report && mine(x.i.body)).at(-1)?.i ?? null;
}
export const selectReport = (items, config, opts) => selectReportItem(items, config, opts)?.body ?? "";

// Whether a process still runs on this machine (EPERM: it runs under another user); the engine lease uses it.
export const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

// JSON Schema of the envelope, derived from ROUTES. workflow/spec/report.schema.json is this, and a test keeps it so.
export function reportSchema() {
  const num = { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] };
  const tradeoffList = { type: "array", minItems: 1, maxItems: TRADEOFFS_MAX, items: { type: "string", minLength: 1 } };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "APM agent report envelope",
    type: "object",
    additionalProperties: false,
    required: KEYS,
    dependentRequired: { recommend: ["options"], recommendWhy: ["recommend"] },
    properties: {
      v: { const: 1 },
      role: { enum: ROLES },
      issue: num,
      pr: num,
      status: { type: "string" },
      next: { enum: NEXTS },
      needs: { anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
      summary: { type: "string", minLength: 1, maxLength: SUMMARY_MAX, pattern: "^[^\\n]*$" },
      head: { type: "string", pattern: SHA.source },
      focus: { type: "string" },
      findings: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["file", "scenario", "suggestion"],
          properties: { file: { type: "string", minLength: 1 }, line: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] }, scenario: { type: "string", minLength: 1 }, suggestion: { type: "string", minLength: 1 } },
        },
      },
      findingResults: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["id", "status"],
          properties: { id: { type: "string", pattern: FINDING_RESULT_ID.source }, status: { enum: FINDING_RESULT_STATUSES }, reason: { type: "string" } },
          if: { properties: { status: { const: "rejected" } } },
          then: { required: ["reason"], properties: { reason: { type: "string", pattern: "\\S" } } },
        },
      },
      options: {
        type: "array", minItems: OPTIONS_MIN, maxItems: OPTIONS_MAX,
        items: {
          type: "object", additionalProperties: false, required: OPTION_KEYS, not: { required: ["allows", "subscribe"] },
          properties: { id: { type: "string", pattern: OPTION_ID.source }, label: { type: "string", minLength: 1 }, does: { type: "string", minLength: 1 },
            pros: tradeoffList, cons: tradeoffList,
            subscribe: {
              type: "object", additionalProperties: false, required: ["signal"],
              properties: { signal: { enum: SIGNALS }, target: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] } },
            },
            allows: {
              type: "object", additionalProperties: false, required: ALLOWS_KEYS,
              properties: { pattern: { type: "string", minLength: 1, maxLength: ALLOWS_PATTERN_MAX, pattern: ALLOWS_PATTERN.source }, run: { const: ALLOWS_RUN } },
            },
          },
        },
      },
      recommend: { type: "string", pattern: OPTION_ID.source },
      recommendWhy: { type: "string", minLength: 1 },
      sameAs: { type: "string", pattern: SAME_AS.source },
      subscribe: {
        type: "object", additionalProperties: false, required: ["signal"],
        properties: { signal: { enum: SIGNALS }, target: { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] } },
      },
      run: { type: "string", pattern: RUN_ID.source },
    },
    allOf: ROLES.map((role) => ({
      if: { properties: { role: { const: role } } },
      then: {
        ...(() => {
          const barred = [...(OPTION_ROLES.includes(role) ? [] : ["subscribe"]), ...(ALLOWS_ROLES.includes(role) ? [] : ["allows"])];
          return barred.length ? { properties: { options: { items: { not: { anyOf: barred.map((k) => ({ required: [k] })) } } } } } : {};
        })(),
        ...(() => {
          // The reviewer has focus, findings and head. Every role but the implementer has no findingResults.
          const barred = [...(role === "reviewer" ? [] : [{ required: ["head"] }, { required: ["focus"] }, { required: ["findings"] }].slice(HEAD_ROLES.includes(role) ? 1 : 0)), ...(role === "implementer" ? [] : [{ required: ["findingResults"] }])];
          return barred.length ? { not: { anyOf: barred } } : {};
        })(),
        oneOf: Object.entries(ROUTES[role]).map(([status, r]) => ({
          properties: { status: { const: status }, next: { const: r.next }, needs: status === "needs-user" ? { type: "string", minLength: 1 } : { type: "null" } },
          ...(needsHead({ role, status }) ? { required: role === "reviewer" ? ["head", "findings"] : ["head"] } : {}),
          ...(() => {
            const barred = [...(allowsOptions({ role, status }) ? [] : ["options", "recommend", "recommendWhy"]), ...(allowsSubscribe({ role, status }) ? [] : ["subscribe"]), ...(allowsSameAs({ role, status }) ? [] : ["sameAs"]), ...(role !== "implementer" || allowsFindingResults({ role, status }) ? [] : ["findingResults"])];
            return barred.length ? { not: { anyOf: barred.map((k) => ({ required: [k] })) } } : {};
          })(),
        })),
      },
    })),
  };
}

// The routing table as Markdown. workflow/spec/report.md contains exactly this (tested).
export function routingTable() {
  const rows = ROLES.flatMap((role) => Object.entries(ROUTES[role]).map(([status, r]) => `| ${role} | \`${status}\` | ${r.next} | ${r.action} |`));
  const missing = [
    `| any | missing or invalid block, first time | ${MISSING.resend.next} | ${MISSING.resend.action} |`,
    `| any | missing or invalid block, second time | ${MISSING.stuck.next} | ${MISSING.stuck.action} |`,
  ];
  return ["| Role | Status | Next | Engine action |", "|---|---|---|---|", ...rows, ...missing].join("\n");
}
