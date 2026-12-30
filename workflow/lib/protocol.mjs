// The workflow protocol as code: states, markers, signals and results. Normative text: workflow/spec/states.md.

import { hasMarker, PHASES, phaseOf } from "../../shared/markers.mjs";
import { sameName } from "../../shared/helpers.mjs";
import { compareQueue, inGroup, labelNames } from "../../shared/queue-order.mjs";

export const STATES = ["Backlog", "Triage", "Ready", "Working", "PendingDesign", "PendingReview", "Blocked"];
export const PR_STATES = ["Working", "PendingDesign", "PendingReview", "Blocked"];
// The verifier's verdict on a PR's current head (group verdict, workflow/spec/labels.md); fixed names, like the states.
export const VERDICT_LABELS = { pass: "Verdict:Pass", fail: "Verdict:Fail" };
// Mode label for maintainer-managed lifecycles: the APM engine starts no automatic workers on items carrying it.
export const MANUAL_LABEL = "Manual";
export const EPIC_LABEL = "Epic";

// Phase markers (shared/markers.mjs) move the line after which maintainer input counts as new; the others only mark agent text.
export { PHASES, phaseOf };
export const marker = (name) => `<!-- apm:${name} -->`;
// Any `<!-- tool:word -->` first line is an automation's comment, including a repository's own tools.
const ANY_MARKER_RE = /^\s*<!-- [\w-]+:[\w-]+/;

export const isBlockerNote = (body = "") => hasMarker(body, "blocked");

// item: { body, at, login, bot, approved?, changes?, commit? } — a comment, review or inline comment, oldest first or
// not; commit is the commit a review was given on.
// agents: provider names whose `[name]` prefix marks text an agent wrote under a person's login.
export function isAgentItem(item, agents = []) {
  const body = item.body || "";
  if (item.bot || ANY_MARKER_RE.test(body)) return true;
  return agents.some((a) => body.trimStart().toLowerCase().startsWith(`[${a.toLowerCase()}]`));
}
// GitHub logins are case-insensitive.
export const isMaintainer = (login, maintainers) => Boolean(login) && maintainers.some((m) => sameName(m, login));
// A maintainer, or with `identity: app` the App the agents write as (bot login `<appSlug>[bot]`): who may post reports
// or make work dispatchable. Other bots are not trusted.
export const isTrustedActor = (login, bot, { maintainers, identity, appSlug }) =>
  isMaintainer(login, maintainers) || (identity === "app" && Boolean(bot) && Boolean(appSlug) && sameName(login, `${appSlug}[bot]`));
export const isSignalItem = (item, opts) => isMaintainer(item.login, opts.maintainers) && !isAgentItem(item, opts.agents);

const sorted = (items) => [...items].sort((a, b) => a.at.localeCompare(b.at));
const latestAt = (items, test) => items.reduce((at, i) => (test(i.body || "") && i.at > at ? i.at : at), "");
const latestPhase = (items) => latestAt(items, (b) => phaseOf(b) !== null);

// The newest maintainer signal after the newest phase marker, or null.
// opts: { maintainers, agents, approveCommand?, prAuthor?, headAt?, headSha? } — prAuthor and headAt enable the
// approve command (default /approve) on a maintainer's own PR. With headSha, an Approve review counts only on that
// commit: an approval covers the commit it was given on (states.md §3.1), so a push after it needs a new one.
// Whether a comment body carries the `/reject` command.
export const isRejectText = (body) => /(^|\s)\/reject\b/.test(body || "");

export function userSignal(items, opts) {
  const since = latestPhase(items);
  const fresh = sorted(items).filter((i) => i.at > since && isSignalItem(i, opts));
  const text = (i) => (i.body || "").trim();
  const selfPr = isMaintainer(opts.prAuthor, opts.maintainers);
  const command = (opts.approveCommand || "/approve").toLowerCase();
  const approveComment = (i) => text(i).toLowerCase() === command;
  if (fresh.some((i) => isRejectText(i.body))) return { action: "reject", at: fresh.at(-1).at };
  // An item without a commit key (older callers) counts as before; GitHub's null commit (unknown) is stale.
  const current = (i) => !opts.headSha || i.commit === undefined || i.commit === opts.headSha;
  const approved = fresh.filter((i) => (i.approved && current(i)) || (selfPr && approveComment(i) && opts.headAt && i.at > opts.headAt));
  // A stale approval (a /approve older than the head commit, an Approve review on an older commit) is neither
  // approval nor feedback. Feedback after the newest approval wins over it: the implementer answers it first.
  const said = fresh.filter((i) => i.changes || (!i.approved && text(i) && !approveComment(i)));
  if (approved.length && !(said.length && said.at(-1).at > approved.at(-1).at)) return { action: "approve", at: approved.at(-1).at, by: approved.at(-1).login };
  return said.length ? { action: "revise", at: said.at(-1).at } : null;
}

// Blocked issues an agent got stuck on (its phase marker is newer than any manual blocker note) resume their phase.
export const resumeSignal = (items, opts) =>
  latestPhase(items) > latestAt(items, isBlockerNote) ? userSignal(items, opts) : null;

// A manual block (`apm:blocked` newer than any phase marker) that a maintainer answered: the time of that answer.
export function blockedReply(items, opts) {
  const all = sorted(items);
  const note = all.findLast((i) => isBlockerNote(i.body));
  if (!note || note.at <= latestPhase(items)) return null;
  return all.findLast((i) => i.at > note.at && isSignalItem(i, opts) && (i.body || "").trim())?.at ?? null;
}

export const hasManualLabel = (item) => Boolean(item) && labelNames(item).includes(MANUAL_LABEL);
// An epic is a tracker above split items: its items are the work, so the engine starts no planner or implementer on it.
export const isEpic = (item) => Boolean(item) && labelNames(item).includes(EPIC_LABEL);
// The issues an issue depends on: GitHub's native "blocked by" relation first (issue.blockedBy, numbers, from the
// snapshot or the dependencies API), and only when it names none, the `Depends on #<n>` lines of the body
// (dependsPattern). Without itself.
export function issueDependencies(issue, dependsPattern, self = issue?.number ?? null) {
  const native = Array.isArray(issue?.blockedBy) ? issue.blockedBy.filter((n) => Number.isInteger(n) && n > 0 && n !== self) : [];
  if (native.length) return [...new Set(native)];
  const body = typeof issue === "string" ? issue : issue?.body;
  if (!body || !dependsPattern) return [];
  let re;
  try {
    re = new RegExp(dependsPattern, "gi");
  } catch {
    return [];
  }
  return [...new Set([...String(body).matchAll(re)].map((m) => Number(m[1])).filter((n) => n > 0 && n !== self))];
}
const dependsOnOpen = (dependsPattern, openNumbers) => (issue) => issueDependencies(issue, dependsPattern).some((n) => openNumbers.has(n));

// The one queue order (Ready dispatch, planning, Backlog promotion, status, pool, the board): highest priority first
// (catalog order, no label last), then lowest issue number. It lives in shared/queue-order.mjs for the board server.
export { compareQueue };

// "Priority:P1" or "no priority": the priority part of a rank explanation.
const priorityText = (issue, catalog) => inGroup(issue, catalog, "priority").join(", ") || "no priority";
const rankWhy = (issue, catalog) => `${priorityText(issue, catalog)}, then lowest issue number`;

// Orders issues into the queue. ready: issues without an open dependency, best first, each { issue, rank (1-based),
// why }. waiting: issues that depend on a still-open issue, prerequisites (within this list) before dependents, ties in
// queue order, each { issue, on: [open issue numbers] }; a dependency cycle ends in queue order. The result does not
// depend on the input order.
export function queueOrder(issues, { open, dependsPattern, catalog }) {
  if (!Array.isArray(catalog)) throw new Error("queueOrder needs the label catalog (config.labels)");
  const cmp = compareQueue(catalog);
  const sortedIssues = [...issues].sort(cmp);
  const onOf = (i) => issueDependencies(i, dependsPattern).filter((n) => open.has(n));
  const ready = [];
  let waiting = [];
  for (const issue of sortedIssues) {
    const on = onOf(issue);
    if (on.length) waiting.push({ issue, on });
    else ready.push({ issue, rank: ready.length + 1, why: rankWhy(issue, catalog) });
  }
  const ordered = [];
  while (waiting.length) {
    const numbers = new Set(waiting.map((w) => w.issue.number));
    // Only cycles are left when none is free: take the first issue that is on one, never a dependent outside it.
    const reaches = (from, target, seen = new Set()) => from.on.some((n) => n === target || (numbers.has(n) && !seen.has(n) && seen.add(n) && reaches(waiting.find((w) => w.issue.number === n), target, seen)));
    const next = waiting.find((w) => !w.on.some((n) => numbers.has(n))) ?? waiting.find((w) => reaches(w, w.issue.number)) ?? waiting[0];
    ordered.push(next);
    waiting = waiting.filter((w) => w !== next);
  }
  return { ready, waiting: ordered };
}

export const typeOf = (issue) => issue.type?.name ?? issue.type ?? null;

// The type rule as a value: null when the issue passes, or { reason, type } when the rule alone keeps it out.
// reason is missing (no type), unsupported (the type is not in issueTypes) or unavailable (GitHub did not
// return the type field, so issue.type is undefined). type is the unsupported name, else null.
export function typeProblem(issue, issueTypes) {
  if (!issueTypes?.length) return null;
  if (issue?.type === undefined) return { reason: "unavailable", type: null };
  const name = typeOf(issue);
  if (name == null) return { reason: "missing", type: null };
  if (!issueTypes.includes(name)) return { reason: "unsupported", type: name };
  return null;
}

// One human line for a typeProblem: the reason and the remedy share the helper with pool, status and labels check.
export const typeRemedy = (issueTypes) => `set one of ${issueTypes.join(", ")}`;
export function typeReasonText(problem, issueTypes) {
  if (!problem) return "";
  if (problem.reason === "missing") return "issue type missing";
  if (problem.reason === "unavailable") return "issue type unavailable (GitHub did not return the type)";
  return `issue type "${problem.type}" is not one of ${issueTypes.join(", ")}`;
}

// Backlog issues the type rule alone keeps out: the same base checks as backlogCandidates (Backlog, not Manual,
// skip, linked, open dependency, exclude, trust), then only the issues typeProblem rejects, in queue order.
// Each entry is { issue, priority, reason, remedy }. The admission result does not change.
export function backlogTypeExclusions(issues, { open, skip = new Set(), linked = new Set(), parked = new Map(), dependsPattern, catalog, issueTypes = [], exclude = [], trust, labeler = () => null }) {
  if (!Array.isArray(catalog)) throw new Error("backlogTypeExclusions needs the label catalog (config.labels)");
  if (!trust?.maintainers) throw new Error("backlogTypeExclusions needs trust: { maintainers, identity }");
  if (!issueTypes?.length) return [];
  const trusted = (u) => Boolean(u?.login) && isTrustedActor(u.login, u.bot, trust);
  const waits = dependsOnOpen(dependsPattern, open);
  return issues
    .filter((i) => labelNames(i).includes("Backlog") && !hasManualLabel(i) && !isEpic(i) &&!skip.has(i.number) && !linked.has(i.number) && !parked.has(i.number) && !waits(i))
    .filter((i) => typeProblem(i, issueTypes))
    .filter((i) => !labelNames(i).some((n) => exclude.includes(n)))
    .filter((i) => trusted({ login: i.user?.login, bot: i.user?.type === "Bot" }) || trusted(labeler(i.number)))
    .sort(compareQueue(catalog))
    .map((issue) => {
      const problem = typeProblem(issue, issueTypes);
      return { issue, priority: priorityText(issue, catalog), reason: problem.reason, type: problem.type, remedy: typeRemedy(issueTypes) };
    });
}

// Backlog issues the supervisor or dispatcher may move to Ready on their own, best first. Mechanical: labels,
// body and the lists below, no judgment. Ranked as the queue (compareQueue): priority, then lowest issue number; type and
// size only decide eligibility. An issue with the largest size label is kept with `plan: true`: a planner splits it, nobody implements it.
// skip: numbers in handled.txt/deferred.txt; linked: issues an open PR already works on; exclude: label names kept out.
// Only trusted work qualifies (trust: { maintainers, identity }): a maintainer or the trusted bot opened the issue, or
// was the last to add Backlog to it. labeler(number) -> { login, bot } | null reads that, and is called only for
// issues from anyone else that pass every other check, since it costs a GitHub call.
export function backlogCandidates(issues, { open, skip = new Set(), linked = new Set(), parked = new Map(), dependsPattern, catalog, issueTypes = [], exclude = [], trust, labeler = () => null }) {
  if (!Array.isArray(catalog)) throw new Error("backlogCandidates needs the label catalog (config.labels)");
  if (!trust?.maintainers) throw new Error("backlogCandidates needs trust: { maintainers, identity }");
  const trusted = (u) => Boolean(u?.login) && isTrustedActor(u.login, u.bot, trust);
  const waits = dependsOnOpen(dependsPattern, open);
  const largest = catalog.filter((l) => l.group === "size").at(-1)?.name;
  return issues
    .filter((i) => labelNames(i).includes("Backlog") && !hasManualLabel(i) && !isEpic(i) &&!skip.has(i.number) && !linked.has(i.number) && !parked.has(i.number) && !waits(i))
    .filter((i) => !typeProblem(i, issueTypes))
    .filter((i) => !labelNames(i).some((n) => exclude.includes(n)))
    .filter((i) => trusted({ login: i.user?.login, bot: i.user?.type === "Bot" }) || trusted(labeler(i.number)))
    .sort(compareQueue(catalog))
    .map((issue, k) => ({ issue, rank: k + 1, plan: Boolean(largest) && labelNames(issue).includes(largest), why: rankWhy(issue, catalog) }));
}

// Agents other than implementers get their model by role (revisers are implementers, so they still use the issue's model).
export const MODEL_ROLES = ["verifier", "reviewer", "planner", "setup", "follow-up"];
export const DISPATCH_ROLES = ["implementer", "planner", "verifier", "reviewer", "setup", "follow-up"];
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
export const PERMISSION_MODES = ["accept-edits", "auto", "plan"];

const MODEL_EFFORT_RE = new RegExp(`-(${EFFORT_LEVELS.join("|")})$`, "i");
// Effort level encoded in a model name's depth suffix (e.g. "gemini-4-neon-medium" -> "medium"), or "".
export const effortFromModel = (model) => {
  const m = MODEL_EFFORT_RE.exec(String(model || "").trim());
  return m ? m[1].toLowerCase() : "";
};
export const usesEffortPlaceholder = (command) => Array.isArray(command) && command.some((a) => typeof a === "string" && a.includes("{effort}"));
const usesModelPlaceholder = (command) => Array.isArray(command) && command.some((a) => typeof a === "string" && a.includes("{model}"));
export const commandPassesEffort = (command) =>
  Array.isArray(command) && command.some((a) => typeof a === "string" && (a === "--effort" || a.startsWith("--effort=")));

// A tier name (providers.<name>.tiers) stands for its model; any other value is already a model id. "" means the
// provider's (or the agent definition's) own default.
export const resolveTier = (value, tiers = {}) => (value && Object.hasOwn(tiers || {}, value) ? tiers[value] : value || "");

const toList = (v) => (Array.isArray(v) ? v.filter(Boolean) : v ? [v] : []);

// Ordered candidate models for a role, from providers.<name>.roles (string or list of tiers/model ids).
export const modelListForRole = (provider, role) => toList(provider.roles?.[role]).map((v) => resolveTier(v, provider.tiers)).filter(Boolean);

// The primary model for a role, from providers.<name>.roles; "" when the role has none.
export const modelForRole = (provider, role) => modelListForRole(provider, role)[0] || "";

// Reasoning effort for a role: explicit override -> when the command does not pass {effort}, the effort implied by the
// role's primary model name -> explicit role -> tier of the role's primary model -> default -> "".
export function effortForRole(provider, role, override = "") {
  if (override) return override;
  const cmd = role === "reviewer" && Array.isArray(provider.review?.command) ? provider.review.command : provider.command;
  if (Array.isArray(cmd) && !usesEffortPlaceholder(cmd)) return effortFromModel(modelForRole(provider, role));
  const e = provider.efforts || {};
  const rawModel = toList(provider.roles?.[role])[0] ?? "";
  return e[role] || (rawModel && Object.hasOwn(provider.tiers || {}, rawModel) ? e[rawModel] : "") || e.default || "";
}

// Reasoning effort for an issue: override -> when the command does not pass {effort}, the effort implied by the chosen
// model name -> explicit mode/size label in efforts -> the entry `models.default` names (default: M takes efforts.M) ->
// tier of picked model -> default -> "".
export function effortForIssue(issue, provider, catalog, override = "") {
  if (override) return override;
  if (Array.isArray(provider.command) && !usesEffortPlaceholder(provider.command)) {
    return effortFromModel(modelFor(issue, provider.models, catalog, provider.tiers));
  }
  const e = provider.efforts || {};
  const { default: def, ...byLabel } = e;
  const labelHit = toList(pickModel(issue, byLabel, catalog))[0] || "";
  if (labelHit && EFFORT_LEVELS.includes(labelHit)) return labelHit;
  const { entry } = sizeChoice(issue, provider.models, catalog);
  const entryHit = entry && entry !== "default" ? toList(e[entry])[0] || "" : "";
  if (entryHit && EFFORT_LEVELS.includes(entryHit)) return entryHit;
  const rawModel = toList(pickModel(issue, provider.models, catalog))[0] ?? "";
  return (rawModel && Object.hasOwn(provider.tiers || {}, rawModel) ? e[rawModel] : "") || def || "";
}

// Ordered candidate models for an issue (string or list in `models`); each entry may name a tier or a model id.
export function modelListFor(issue, models, catalog, tiers = {}) {
  return toList(pickModel(issue, models, catalog)).map((v) => resolveTier(v, tiers)).filter(Boolean);
}

// The primary model for an issue. A mode label decides alone: its model, else `default` (size is not consulted). Without a
// mode label, the size label's model, else `default`. Labels are looked up in `models` by full name or by the part
// after `Key:` (so `Size:S` matches `S`). A value may name a tier or a list of tiers/models; `default` may also name
// another entry (`default: M`). "" means provider default.
export function modelFor(issue, models, catalog, tiers = {}) {
  return modelListFor(issue, models, catalog, tiers)[0] || "";
}

// Which entry of `models` decides an issue's model, and why: { entry, from, label }. from is "mode" (a mode label
// decides alone: its entry, else the default), "label" (a size label with an entry) or "default" (no size label, or
// none with an entry; label then names the size label without an entry, else null). A `default` that names another
// entry (default: M) stands for that entry, one level; entry is then that key. entry is null when nothing matches.
export function sizeChoice(issue, models, catalog) {
  if (!Array.isArray(catalog)) throw new Error("modelFor needs the label catalog (config.labels)");
  models ||= {};
  const keyOf = (name) => [name, name.slice(name.indexOf(":") + 1)].find((k) => models[k] !== undefined && models[k] !== null) ?? null;
  const fallback = () => {
    const d = models.default;
    const alias = typeof d === "string" && d !== "default" ? keyOf(d) : null;
    return alias && alias !== "default" ? alias : d !== undefined && d !== null ? "default" : null;
  };
  const [mode] = inGroup(issue, catalog, "mode").filter((m) => m !== MANUAL_LABEL);
  if (mode) return { entry: keyOf(mode) ?? fallback(), from: "mode", label: mode };
  const sizes = inGroup(issue, catalog, "size");
  const hit = sizes.find((s) => keyOf(s));
  if (hit) return { entry: keyOf(hit), from: "label", label: hit };
  return { entry: fallback(), from: "default", label: sizes[0] || null };
}

function pickModel(issue, models, catalog) {
  const { entry } = sizeChoice(issue, models, catalog);
  return entry ? models[entry] : "";
}

// Everything an implementer starts with, and where its size came from: { model, models, effort, sizeFrom, label, entry }.
export function modelChoice(issue, provider, catalog, effortOverride = "") {
  const { entry, from, label } = sizeChoice(issue, provider.models, catalog);
  const models = modelListFor(issue, provider.models, catalog, provider.tiers);
  return { model: models[0] || "", models, effort: effortForIssue(issue, provider, catalog, effortOverride), sizeFrom: from, label, entry };
}

// One line on where an issue's size came from, for spawn and model output.
export function describeSize({ sizeFrom, label, entry }) {
  const via = entry && entry !== "default" ? `models.default -> ${entry}` : "models.default";
  if (sizeFrom === "label") return `size from label ${label}`;
  if (sizeFrom === "mode") return entry === label || (label && entry === label.slice(label.indexOf(":") + 1)) ? `mode label ${label}` : `mode label ${label} (no entry: ${via})`;
  return label ? `${label} has no models entry: ${via}` : `no Size label: ${via}`;
}

// Depth of a tier name or model id by its tier's position (providers.<name>.tiers, lightest first); -1 when unknown.
export function tierDepth(value, tiers = {}) {
  const names = Object.keys(tiers || {});
  const byName = names.indexOf(value);
  return byName >= 0 ? byName : names.findIndex((t) => tiers[t] === value);
}

export function exploreLightProblem(provider) {
  const first = toList(provider.models?.Explore)[0];
  if (first && (first === "light" || first === provider.tiers?.light)) {
    return "models.Explore starts with the light tier";
  }
  return null;
}

// The doctor warning for a provider: models.default resolves to a deeper first model than the M entry. null when fine.
export function defaultDepthProblem(provider) {
  const models = provider.models || {};
  const first = (key) => toList(models[key])[0];
  if (models.default === undefined || models.M === undefined) return null;
  const alias = typeof models.default === "string" && models.default !== "default" && models[models.default] !== undefined ? models.default : null;
  const def = first(alias || "default");
  const m = first("M");
  const dd = tierDepth(def, provider.tiers);
  const md = tierDepth(m, provider.tiers);
  if (dd < 0 || md < 0 || dd <= md) return null;
  return `models.default starts with ${def}, deeper than the M entry (${m}): unsized issues run on it`;
}

function literalModelsIn(command = []) {
  if (!Array.isArray(command)) return [];
  const out = [];
  for (let i = 0; i < command.length; i++) {
    const a = command[i];
    if (typeof a !== "string") continue;
    if (a === "--model" && typeof command[i + 1] === "string" && !command[i + 1].includes("{")) out.push(command[i + 1]);
    else if (a.startsWith("--model=") && !a.includes("{")) out.push(a.slice("--model=".length));
  }
  return out;
}

// Doctor warning for an agy provider: command or review.command passes --effort together with a depth-suffixed model.
// Returns { commands, models, detail } or null when fine.
export function agyEffortProblem(provider) {
  const tiers = provider.tiers || {};
  const models = provider.models || {};
  const hasReviewCmd = Array.isArray(provider.review?.command);
  const workModels = [
    ...(usesModelPlaceholder(provider.command)
      ? [
          ...Object.entries(models)
            .filter(([k, v]) => !(k === "default" && typeof v === "string" && v !== "default" && models[v] !== undefined))
            .flatMap(([, v]) => toList(v))
            .map((v) => resolveTier(v, tiers)),
          ...Object.entries(provider.roles || {})
            .filter(([r]) => r !== "reviewer" || !hasReviewCmd)
            .flatMap(([, v]) => toList(v))
            .map((v) => resolveTier(v, tiers)),
        ]
      : []),
    ...literalModelsIn(provider.command),
  ];
  const reviewModels = [
    ...(usesModelPlaceholder(provider.review?.command) ? modelListForRole(provider, "reviewer") : []),
    ...literalModelsIn(provider.review?.command),
  ];
  const badCommands = [];
  const suffixed = [];
  if (commandPassesEffort(provider.command)) {
    const hits = workModels.filter((m) => Boolean(effortFromModel(m)));
    if (hits.length) {
      badCommands.push("command");
      suffixed.push(...hits);
    }
  }
  if (commandPassesEffort(provider.review?.command)) {
    const hits = reviewModels.filter((m) => Boolean(effortFromModel(m)));
    if (hits.length) {
      badCommands.push("review.command");
      suffixed.push(...hits);
    }
  }
  if (!badCommands.length) return null;
  const unique = [...new Set(suffixed)];
  return {
    commands: badCommands,
    models: unique,
    detail: `${badCommands.join(" and ")} passes --effort together with depth-suffixed model ${unique[0]}: agy rejects --effort when the model name already carries a depth`,
  };
}

// The state an issue ends in after a work-issue run (null: closed, no state).
export const stateAfter = (result) =>
  result === "done" ? null : { "awaiting-approval": "PendingReview", split: "PendingReview", "design-review": "PendingDesign" }[result] || "Blocked";

export const branchFor = (prefix, issue) => `${prefix}${issue}`;
export function issueFromBranch(prefix, ref = "") {
  if (!ref.startsWith(prefix)) return null;
  const n = ref.slice(prefix.length);
  return /^\d+$/.test(n) ? Number(n) : null;
}

// Tracking issues list children as `- [ ] #12`; tick the ones that are closed. Returns { body, children }.
export function tickChecklist(body = "", isClosed) {
  const re = /^(\s*[-*] \[)([ xX])(\]\s*#(\d+))/gm;
  const children = [...body.matchAll(re)].map((m) => Number(m[4]));
  return { body: body.replace(re, (all, a, mark, rest, n) => (mark === " " && isClosed(Number(n)) ? `${a}x${rest}` : all)), children };
}
