// The report envelope every agent ends with, and the overseer's routing table. Spec: workflow/spec/report.md.
// The overseer reads only formatLine() output and acts by ROUTES; it never opens transcripts or diffs.
import { hasMarker } from "../../shared/markers.mjs";
import { isTrustedActor, marker } from "./protocol.mjs";

export const FENCE = "apm-report";
export const REPORT_MARKER = marker("report");
export const SUMMARY_MAX = 120;

const MAINTAINER = (what) => ({ next: "maintainer", action: `Put the issue in Blocked if it is open and not there yet (\`apm-flow issue-state <issue> Blocked\`, and \`apm-flow pr-label <pr> Blocked\` for its open PR), then pass \`needs\` to the maintainer verbatim (${what}).` });
const RETRY = { next: "retry", action: "Call the same agent back once to continue from its checkpoint. A second `failed` from it: mark it stuck and tell the maintainer." };

// role -> status -> { next, action }. `next` is fixed by the status; the action is what the overseer does, nothing more.
const POOL = { next: "dispatch", action: "Run `apm-flow pool` and dispatch its items up to the cap; an item marked `(from Backlog)` goes through `apm-flow promote <n>` first." };
export const ROUTES = {
  implementer: {
    "awaiting-approval": { next: "verify", action: "Dispatch the verifier on the PR (the PR's own verifier if it has one)." },
    "design-review": { next: "maintainer", action: "Tell the maintainer the design draft PR waits for them." },
    split: POOL,
    "needs-user": MAINTAINER("implementation question"),
    failed: RETRY,
  },
  verifier: {
    pass: { next: "maintainer", action: "Post the report on the PR. If the PR is not a draft, its head is still the commit the verifier checked, no implementer is running for the issue, and the issue or the PR is still in `Working` (a revise left it there), move that one to `PendingReview` (`apm-flow issue-state <n> PendingReview` for the issue, `apm-flow pr-label <pr> PendingReview` for the PR). Then tell the maintainer the PR is ready for their approval." },
    fail: { next: "implementer", action: "Post the report on the PR, then call the PR's implementer back: \"Fix every blocking item and nit in the latest apm:report comment on the PR.\"" },
    "needs-user": MAINTAINER("the verdict needs a decision"),
    failed: RETRY,
  },
  lander: {
    done: { next: "none", action: "Run `apm-flow audit`; the issue is done." },
    "awaiting-approval": { next: "verify", action: "The lander changed the PR after approval, so the approval no longer counts. Dispatch the PR's verifier again; the maintainer approves anew." },
    "needs-user": MAINTAINER("landing needs approval or a decision"),
    failed: RETRY,
  },
  planner: {
    planned: POOL,
    "needs-user": MAINTAINER("scope decision"),
    failed: RETRY,
  },
  deployer: {
    succeeded: { next: "none", action: "Deployment succeeded; report the result to the maintainer." },
    "needs-user": { next: "maintainer", action: "Pass `needs` to the maintainer verbatim (deployment needs a decision)." },
    failed: RETRY,
  },
  setup: {
    ready: { next: "none", action: "Continue the loop." },
    "needs-user": { next: "maintainer", action: "Stop the loop and pass `needs` to the maintainer verbatim." },
    failed: { next: "maintainer", action: "Stop the loop and tell the maintainer setup failed, with the summary." },
  },
};
export const ROLES = Object.keys(ROUTES);
export const NEXTS = [...new Set(Object.values(ROUTES).flatMap((r) => Object.values(r).map((x) => x.next)))];
const KEYS = ["v", "role", "issue", "pr", "status", "next", "needs", "summary"];
// The verifier's `head`: the PR head commit it checked, so its verdict labels that commit only (workflow/lib/verdict.mjs).
// Required on its pass and fail, allowed on its other statuses, and no other role has it.
// The optional `run`: the id of the agent run that wrote the report (`report post --run`), so `report parse` can tell
// concurrent or back-to-back runs of one role apart. Any role may carry it; reports without it are legacy and still parse.
// The optional `deploy`: the deployment id for a deployer run; allowed only for the deployer role.
const OPTIONAL = ["head", "run", "deploy"];
export const RUN_ID = /^[\w.:-]{1,64}$/;
export const DEPLOY_ID = /^[\w.:-]{1,64}$/;
export const HEAD_STATUSES = ["pass", "fail"];
const SHA = /^[0-9a-f]{40}$/;
export const needsHead = (r) => r?.role === "verifier" && HEAD_STATUSES.includes(r.status);

// What the overseer does when a report is missing or invalid: `resend` once, then `stuck` (see workflow/spec/report.md).
export const MISSING = {
  resend: { next: "resend", action: "Ask the agent once: \"Resend only your apm-report block.\" Do not open its transcript or the diff." },
  stuck: { next: "maintainer", action: "The agent is stuck. Tell the maintainer; do not fill the gap yourself." },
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
  if (r.issue === null && r.pr === null && r.role !== "setup" && r.role !== "deployer") errors.push("issue or pr is required");
  if (r.status === "needs-user" ? typeof r.needs !== "string" || !r.needs.trim() : r.needs !== null) errors.push("needs is the maintainer question when status is needs-user, otherwise null");
  if (typeof r.summary !== "string" || !r.summary.trim() || r.summary.length > SUMMARY_MAX || /\n/.test(r.summary)) errors.push(`summary is one line of 1-${SUMMARY_MAX} characters`);
  if ("run" in r && (typeof r.run !== "string" || !RUN_ID.test(r.run))) errors.push("run is the run id: 1-64 letters, digits, . : _ -");
  if ("deploy" in r && r.role !== "deployer") errors.push("deploy is only for the deployer");
  else if ("deploy" in r && (typeof r.deploy !== "string" || !DEPLOY_ID.test(r.deploy))) errors.push("deploy is the deployment id: 1-64 letters, digits, . : _ -");
  if ("head" in r && r.role !== "verifier") errors.push("head is only for the verifier");
  else if ("head" in r ? typeof r.head !== "string" || !SHA.test(r.head) : needsHead(r)) errors.push("head is the full SHA of the PR head commit the verifier checked (lowercase hex)");
  return errors;
}

// What `report parse` derives instead of rejecting: a missing `v` is 1, a missing `next` follows from role and status.
// A `next` that is given still has to match. `report post` and the dispatcher stay strict.
export function completeReport(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return r;
  const route = ROUTES[r.role]?.[r.status];
  return { v: 1, ...(route ? { next: route.next } : {}), ...r };
}

// A valid block to fill in, for `apm-flow report template`. A verifier's pass or fail carries `head`: the given SHA,
// else a placeholder to replace (validated as if filled in).
export const HEAD_PLACEHOLDER = "<the full SHA of the PR head you checked>";
export function reportTemplate(role, status, { issue = null, pr = null, head = null, deploy = null } = {}) {
  const route = ROUTES[role]?.[status];
  if (!route) throw new Error(ROUTES[role] ? `status for ${role} must be one of ${Object.keys(ROUTES[role]).join(", ")}` : `role must be one of ${ROLES.join(", ")}`);
  const r = { v: 1, role, issue, pr, status, next: route.next, needs: status === "needs-user" ? "<the question for the maintainer>" : null, summary: "<one line: what happened>" };
  if (head !== null && role !== "verifier") throw new Error("--head is only for the verifier");
  if (deploy !== null && role !== "deployer") throw new Error("--deploy is only for the deployer");
  if (head !== null || needsHead(r)) r.head = head ?? HEAD_PLACEHOLDER;
  if (deploy !== null) r.deploy = deploy;
  const errors = validateReport(r.head === HEAD_PLACEHOLDER ? { ...r, head: "0".repeat(40) } : r);
  if (errors.length) throw new Error(errors.join("; "));
  return "```" + FENCE + "\n" + JSON.stringify(r, null, 2) + "\n```";
}

// The last ```apm-report block in the text counts. Earlier blocks (quoted examples, transcripts) and trailing
// provider output (Codex prints usage lines after the final message) are ignored; CRLF line ends are accepted.
export function extractReport(text, { lenient = false } = {}) {
  const source = String(text || "").replace(/\r\n?/g, "\n");
  const blocks = [...source.matchAll(new RegExp("```" + FENCE + "[ \\t]*\\n([\\s\\S]*?)\\n?```", "g"))];
  if (!blocks.length) return { report: null, errors: [`no \`\`\`${FENCE} block`] };
  let report;
  try {
    report = JSON.parse(blocks.at(-1)[1]);
    if (lenient) report = completeReport(report);
  } catch (e) {
    return { report: null, errors: [`the block is not valid JSON: ${e.message}`] };
  }
  const errors = validateReport(report);
  return { report: errors.length ? null : report, errors };
}

// The message with `run` set in its last apm-report block (`report post --run`). A block that already names another run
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

// The text up to and including the closing fence of the last block, without provider output after it.
export function reportText(text) {
  const source = String(text || "").replace(/\r\n?/g, "\n");
  const last = [...source.matchAll(new RegExp("```" + FENCE + "[ \\t]*\\n[\\s\\S]*?\\n?```", "g"))].at(-1);
  return last ? source.slice(0, last.index + last[0].length) : source;
}

const ref = (r) => (r.issue ? `#${r.issue}` : r.pr ? `PR #${r.pr}` : r.role === "deployer" ? (r.deploy ? `deploy:${r.deploy}` : "deployer") : "setup");
// One line for the overseer: `#12 implementer awaiting-approval -> verify`.
export const formatLine = (r) => `${ref(r)} ${r.role} ${r.status} -> ${r.next}${r.needs ? ` · needs: ${r.needs.replace(/\s+/g, " ")}` : ""}`;
export const routeOf = (r) => ROUTES[r.role][r.status];

// The comment that carries the report on GitHub: the marker, then the agent's message (details first, block last).
export const reportComment = (text) => `${REPORT_MARKER}\n${String(text).trim()}\n`;
export const isReportComment = (body = "") => hasMarker(body, "report");
// Reports count only from a maintainer's login, or with identity: app the App's bot login; anyone else could forge one.
export const trustedReport = (item, config) => isReportComment(item.body) && isTrustedActor(item.login, item.bot, config);
// The newest trusted report among comment items ({ body, login, bot, at }), or "".
// Items may come from several threads (the issue and its PR); the newest by time wins.
export const latestReport = (items, config) =>
  items.filter((i) => trustedReport(i, config)).sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0)).at(-1)?.body ?? "";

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

// agents.md: one line per agent, keyed by number and role:
// `#12 implementer awaiting-approval -> verify · since <iso> · id:<agent> · provider:<provider>`.
// The id and provider are kept from the previous line when an entry omits them (the provider only for the same id).
export function recordLine(text, entry, now = new Date().toISOString()) {
  const key = `${entry.ref} ${entry.role} `;
  const lines = String(text || "").split("\n").filter((l) => l.trim());
  const old = lines.find((l) => l.startsWith(key));
  const id = entry.id ?? / · id:(\S+)/.exec(old || "")?.[1];
  // The old provider belongs to the old agent: kept only while the id stays the same.
  const oldId = / · id:(\S+)/.exec(old || "")?.[1];
  const provider = entry.provider ?? (entry.id == null || entry.id === oldId ? / · provider:(\S+)/.exec(old || "")?.[1] : undefined);
  // run: the id of this agent run, only on its running line; the report that replaces the line drops it.
  // pid: the process `apm-flow spawn` started, only on its running line (a report replaces the line without it).
  const line = `${key}${entry.status} -> ${entry.next} · since ${now}${id ? ` · id:${id}` : ""}${provider ? ` · provider:${provider}` : ""}${entry.run ? ` · run:${entry.run}` : ""}${entry.pid ? ` · pid:${entry.pid}` : ""}`;
  return [...lines.filter((l) => !l.startsWith(key)), line].join("\n") + "\n";
}
// The ledger entry for a missing or invalid report: resend the first time, stuck from then on.
// The run id stays on the line, so a resend is still matched to the same run.
export const missEntry = (previous, ref, role, id, provider, run) =>
  previous === "invalid" || previous === "stuck" ? { ref, role, status: "stuck", next: "maintainer", id, provider, ...(run ? { run } : {}) } : { ref, role, status: "invalid", next: "resend", id, provider, ...(run ? { run } : {}) };

// Whether a process still runs on this machine (EPERM: it runs under another user).
export const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

// Running lines whose report is due: the agent's process (recorded by `apm-flow spawn`) is gone, or `reported(agent)`
// finds a report of its role on GitHub newer than the line, which no one recorded yet. Lines without a pid (subagents)
// are due only when reported. [{ ref, role, number, pr, id, provider, pid, since, why, line }]
export function endedAgents(text, alive = pidAlive, reported = () => false) {
  return String(text || "")
    .split("\n")
    .map((line) => ({ line, m: /^(PR #|#)(\d+) (\S+) running -> .* · since (\S+)/.exec(line), pid: Number(/ · pid:(\d+)/.exec(line)?.[1]) || null }))
    .filter((x) => x.m)
    .map(({ line, m, pid }) => ({
      ref: `${m[1]}${m[2]}`, role: m[3], number: Number(m[2]), pr: m[1] === "PR #", pid, since: m[4], line,
      id: / · id:(\S+)/.exec(line)?.[1] ?? null, provider: / · provider:(\S+)/.exec(line)?.[1] ?? null, run: / · run:(\S+)/.exec(line)?.[1] ?? null,
    }))
    .map((a) => ({ ...a, why: a.pid && !alive(a.pid) ? `pid ${a.pid} gone` : reported(a) ? "report posted" : null }))
    .filter((a) => a.why);
}

// The command that records an ended agent's report.
export const parseCommandFor = (a) =>
  `apm-flow report parse ${a.pr ? "--pr" : "--issue"} ${a.number} --record --role ${a.role}${a.id ? ` --agent ${a.id}` : ""}${a.provider ? ` --provider ${a.provider}` : ""}${a.run ? ` --run ${a.run}` : ""}`;

// The recorded status of an agent, or null.
export const statusOf = (text, ref, role) => {
  const line = String(text || "").split("\n").find((l) => l.startsWith(`${ref} ${role} `));
  return line ? line.slice(`${ref} ${role} `.length).split(" ")[0] : null;
};

// Printed at the top of `apm-flow status` and every `apm-flow watch` return.
export const OVERSEER_REMINDER = [
  "[apm] You orchestrate only: dispatch, route by the table, report. Never edit, diff or re-check work yourself.",
  "[apm] Read agents only through `apm-flow report parse`; never transcripts, logs or diffs.",
  "[apm] Doubt about quality -> dispatch the verifier. Routing table: apm-overseer skill, \"Routing\".",
].join("\n");

// JSON Schema of the envelope, derived from ROUTES. workflow/spec/report.schema.json is this, and a test keeps it so.
export function reportSchema() {
  const num = { anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }] };
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "APM agent report envelope",
    type: "object",
    additionalProperties: false,
    required: KEYS,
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
      run: { type: "string", pattern: RUN_ID.source },
      deploy: { type: "string", pattern: DEPLOY_ID.source },
    },
    allOf: ROLES.map((role) => {
      const forbidden = [...(role === "verifier" ? [] : ["head"]), ...(role === "deployer" ? [] : ["deploy"])];
      const forbid = forbidden.length === 1 ? { not: { required: forbidden } } : forbidden.length > 1 ? { not: { anyOf: forbidden.map((k) => ({ required: [k] })) } } : {};
      return {
        if: { properties: { role: { const: role } } },
        then: {
          ...forbid,
          oneOf: Object.entries(ROUTES[role]).map(([status, r]) => ({
            properties: { status: { const: status }, next: { const: r.next }, needs: status === "needs-user" ? { type: "string", minLength: 1 } : { type: "null" } },
            ...(needsHead({ role, status }) ? { required: ["head"] } : {}),
          })),
        },
      };
    }),
  };
}

// The routing table as Markdown. The apm-overseer skill and workflow/spec/report.md contain exactly this (tested).
export function routingTable() {
  const rows = ROLES.flatMap((role) => Object.entries(ROUTES[role]).map(([status, r]) => `| ${role} | \`${status}\` | ${r.next} | ${r.action} |`));
  const missing = [
    `| any | missing or invalid block, first time | ${MISSING.resend.next} | ${MISSING.resend.action} |`,
    `| any | missing or invalid block, second time | ${MISSING.stuck.next} | ${MISSING.stuck.action} |`,
  ];
  return ["| Role | Status | Next | Overseer action |", "|---|---|---|---|", ...rows, ...missing].join("\n");
}
