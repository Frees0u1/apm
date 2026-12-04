// The workflow protocol as code: states, markers, signals and results. Normative text: workflow/spec/states.md.

export const STATES = ["Backlog", "Triage", "PendingPick", "Working", "PendingDesign", "PendingReview", "Blocked"];
export const PR_STATES = ["Working", "PendingDesign", "PendingReview"];

// Phase markers move the line after which maintainer input counts as new; the others only mark agent text.
export const PHASES = ["plan", "design-review", "awaiting-approval", "needs-user", "done", "rejected"];
export const marker = (name) => `<!-- apm:${name} -->`;
const PHASE_RE = new RegExp(`^\\s*<!-- apm:(${PHASES.join("|")}) -->`);
const BLOCKED_RE = /^\s*<!-- apm:blocked -->/;
// Any `<!-- tool:word -->` first line is an automation's comment, including a repository's own tools.
const ANY_MARKER_RE = /^\s*<!-- [\w-]+:[\w-]+/;

export const phaseOf = (body = "") => PHASE_RE.exec(body)?.[1] ?? null;
export const isBlockerNote = (body = "") => BLOCKED_RE.test(body);

// item: { body, at, login, bot, approved?, changes?, commit? } — a comment, review or inline comment, oldest first or
// not; commit is the commit a review was given on.
// agents: provider names whose `[name]` prefix marks text an agent wrote under a person's login.
export function isAgentItem(item, agents = []) {
  const body = item.body || "";
  if (item.bot || ANY_MARKER_RE.test(body)) return true;
  return agents.some((a) => body.trimStart().toLowerCase().startsWith(`[${a.toLowerCase()}]`));
}
// GitHub logins are case-insensitive.
export const isMaintainer = (login, maintainers) => Boolean(login) && maintainers.some((m) => m.toLowerCase() === login.toLowerCase());
// A maintainer, or with `identity: app` the App the agents write as (bot login `<appSlug>[bot]`): who may post reports
// or make work dispatchable. Other bots are not trusted.
export const isTrustedActor = (login, bot, { maintainers, identity, appSlug }) =>
  isMaintainer(login, maintainers) || (identity === "app" && Boolean(bot) && Boolean(appSlug) && login.toLowerCase() === `${appSlug}[bot]`.toLowerCase());
export const isSignalItem = (item, opts) => isMaintainer(item.login, opts.maintainers) && !isAgentItem(item, opts.agents);

const sorted = (items) => [...items].sort((a, b) => a.at.localeCompare(b.at));
const latestAt = (items, test) => items.reduce((at, i) => (test(i.body || "") && i.at > at ? i.at : at), "");
const latestPhase = (items) => latestAt(items, (b) => PHASE_RE.test(b));

// The newest maintainer signal after the newest phase marker, or null.
// opts: { maintainers, agents, approveCommand?, prAuthor?, headAt?, headSha? } — prAuthor and headAt enable the
// approve command (default /approve) on a maintainer's own PR. With headSha, an Approve review counts only on that
// commit: an approval covers the commit it was given on (states.md §3.1), so a push after it needs a new one.
export function userSignal(items, opts) {
  const since = latestPhase(items);
  const fresh = sorted(items).filter((i) => i.at > since && isSignalItem(i, opts));
  const text = (i) => (i.body || "").trim();
  const selfPr = isMaintainer(opts.prAuthor, opts.maintainers);
  const command = (opts.approveCommand || "/approve").toLowerCase();
  const approveComment = (i) => text(i).toLowerCase() === command;
  if (fresh.some((i) => /(^|\s)\/reject\b/.test(i.body || ""))) return { action: "reject", at: fresh.at(-1).at };
  // An item without a commit key (older callers) counts as before; GitHub's null commit (unknown) is stale.
  const current = (i) => !opts.headSha || i.commit === undefined || i.commit === opts.headSha;
  const land = fresh.filter((i) => (i.approved && current(i)) || (selfPr && approveComment(i) && opts.headAt && i.at > opts.headAt));
  if (land.length) return { action: "land", at: land.at(-1).at, by: land.at(-1).login };
  // A stale approval (a /approve older than the head commit, an Approve review on an older commit) is neither
  // approval nor feedback.
  const said = fresh.filter((i) => i.changes || (!i.approved && text(i) && !approveComment(i)));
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

const labelNames = (issue) => (issue.labels || []).map((l) => (typeof l === "string" ? l : l.name));
// Labels are known by their group in .github/apm.yml (catalog: config.labels), never by name; only state names are fixed.
const inGroup = (issue, catalog, group) => {
  const names = labelNames(issue);
  return catalog.filter((l) => l.group === group && names.includes(l.name)).map((l) => l.name);
};

// The position of the issue's label of a group in the catalog (priority listed highest first, size smallest first);
// no label of the group sorts last.
const groupRank = (issue, catalog, group) => {
  const order = catalog.filter((l) => l.group === group).map((l) => l.name);
  const ranks = inGroup(issue, catalog, group).map((n) => order.indexOf(n));
  return ranks.length ? Math.min(...ranks) : Infinity;
};
const priority = (issue, catalog) => groupRank(issue, catalog, "priority");
const dependsOnOpen = (dependsPattern, openNumbers) => {
  const re = new RegExp(dependsPattern, "gi");
  return (issue) => [...(issue.body || "").matchAll(re)].some((m) => openNumbers.has(Number(m[1])));
};

// Highest priority first, then lowest number; issues that depend on a still-open issue wait.
export function pickIssue(issues, openNumbers, dependsPattern, catalog) {
  if (!Array.isArray(catalog)) throw new Error("pickIssue needs the label catalog (config.labels)");
  const waits = dependsOnOpen(dependsPattern, openNumbers);
  return issues.filter((i) => !waits(i)).sort((a, b) => priority(a, catalog) - priority(b, catalog) || a.number - b.number)[0] || null;
}

const typeOf = (issue) => issue.type?.name ?? issue.type ?? null;

// Backlog issues the overseer or dispatcher may move to PendingPick on their own, best first. Mechanical: labels,
// body and the lists below, no judgment. Ranked by priority, then type in `issueTypes` order, then smaller size,
// then oldest. An issue with the largest size label is kept with `plan: true`: a planner splits it, nobody implements it.
// skip: numbers in handled.txt/deferred.txt; linked: issues an open PR already works on; exclude: label names kept out.
// Only trusted work qualifies (trust: { maintainers, identity }): a maintainer or the trusted bot opened the issue, or
// was the last to add Backlog to it. labeler(number) -> { login, bot } | null reads that, and is called only for
// issues from anyone else that pass every other check, since it costs a GitHub call.
export function backlogCandidates(issues, { open, skip = new Set(), linked = new Set(), dependsPattern, catalog, issueTypes = [], exclude = [], trust, labeler = () => null }) {
  if (!Array.isArray(catalog)) throw new Error("backlogCandidates needs the label catalog (config.labels)");
  if (!trust?.maintainers) throw new Error("backlogCandidates needs trust: { maintainers, identity }");
  const trusted = (u) => Boolean(u?.login) && isTrustedActor(u.login, u.bot, trust);
  const waits = dependsOnOpen(dependsPattern, open);
  const largest = catalog.filter((l) => l.group === "size").at(-1)?.name;
  const typeRank = (i) => (issueTypes.includes(typeOf(i)) ? issueTypes.indexOf(typeOf(i)) : Infinity);
  const cmp = (x, y) => (x === y ? 0 : x < y ? -1 : 1); // Infinity - Infinity is NaN
  return issues
    .filter((i) => labelNames(i).includes("Backlog") && !skip.has(i.number) && !linked.has(i.number) && !waits(i))
    .filter((i) => !issueTypes.length || issueTypes.includes(typeOf(i)))
    .filter((i) => !labelNames(i).some((n) => exclude.includes(n)))
    .filter((i) => trusted({ login: i.user?.login, bot: i.user?.type === "Bot" }) || trusted(labeler(i.number)))
    .sort((a, b) => cmp(priority(a, catalog), priority(b, catalog)) || cmp(typeRank(a), typeRank(b)) || cmp(groupRank(a, catalog, "size"), groupRank(b, catalog, "size")) || a.number - b.number)
    .map((issue) => {
      const inputs = [...inGroup(issue, catalog, "priority"), typeOf(issue), ...inGroup(issue, catalog, "size")].filter(Boolean);
      return { issue, plan: Boolean(largest) && labelNames(issue).includes(largest), why: inputs.length ? inputs.join(", ") : "no priority, type or size" };
    });
}

// Agents other than implementers get their model by role. The lander is the implementer called back, so it keeps the
// implementer's model (a fresh land or revise run uses the issue's model, as the implementer did).
export const MODEL_ROLES = ["verifier", "reviewer", "planner", "setup"];
export const DISPATCH_ROLES = ["implementer", "planner", "verifier", "reviewer", "lander", "setup"];
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
export const PERMISSION_MODES = ["accept-edits", "auto", "plan"];

// A tier name (providers.<name>.tiers) stands for its model; any other value is already a model id. "" means the
// provider's (or the agent definition's) own default.
export const resolveTier = (value, tiers = {}) => (value && Object.hasOwn(tiers || {}, value) ? tiers[value] : value || "");

const toList = (v) => (Array.isArray(v) ? v.filter(Boolean) : v ? [v] : []);

// Ordered candidate models for a role, from providers.<name>.roles (string or list of tiers/model ids).
export const modelListForRole = (provider, role) => toList(provider.roles?.[role]).map((v) => resolveTier(v, provider.tiers)).filter(Boolean);

// The primary model for a role, from providers.<name>.roles; "" when the role has none.
export const modelForRole = (provider, role) => modelListForRole(provider, role)[0] || "";

// Reasoning effort for a role (providers.<name>.efforts): explicit role -> tier of the role's primary model -> default -> "".
export function effortForRole(provider, role, override = "") {
  if (override) return override;
  const e = provider.efforts || {};
  const rawModel = toList(provider.roles?.[role])[0] ?? "";
  return e[role] || (rawModel && Object.hasOwn(provider.tiers || {}, rawModel) ? e[rawModel] : "") || e.default || "";
}

// Reasoning effort for an issue: override -> explicit mode/size label in efforts -> tier of picked model -> default -> "".
export function effortForIssue(issue, provider, catalog, override = "") {
  if (override) return override;
  const e = provider.efforts || {};
  const { default: def, ...byLabel } = e;
  const labelHit = toList(pickModel(issue, byLabel, catalog))[0] || "";
  if (labelHit && EFFORT_LEVELS.includes(labelHit)) return labelHit;
  const rawModel = toList(pickModel(issue, provider.models, catalog))[0] ?? "";
  return (rawModel && Object.hasOwn(provider.tiers || {}, rawModel) ? e[rawModel] : "") || def || "";
}

// Ordered candidate models for an issue (string or list in `models`); each entry may name a tier or a model id.
export function modelListFor(issue, models, catalog, tiers = {}) {
  return toList(pickModel(issue, models, catalog)).map((v) => resolveTier(v, tiers)).filter(Boolean);
}

// The primary model for an issue. A mode label decides alone: its model, else `default` (size is not consulted). Without a
// mode label, the size label's model, else `default`. Labels are looked up in `models` by full name or by the part
// after `Key:` (so `Size:S` matches `S`). A value may name a tier or a list of tiers/models. "" means provider default.
export function modelFor(issue, models, catalog, tiers = {}) {
  return modelListFor(issue, models, catalog, tiers)[0] || "";
}

function pickModel(issue, models, catalog) {
  if (!Array.isArray(catalog)) throw new Error("modelFor needs the label catalog (config.labels)");
  models ||= {};
  const lookup = (name) => models[name] ?? models[name.slice(name.indexOf(":") + 1)];
  const [mode] = inGroup(issue, catalog, "mode");
  if (mode) return lookup(mode) ?? models.default ?? "";
  const hit = inGroup(issue, catalog, "size").map(lookup).find((m) => m !== undefined);
  return hit ?? models.default ?? "";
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

// Only the run's last lines count: a log that merely discusses quotas or 429s must not trigger a cooldown.
const RATE_LIMIT_RE = /usage limit reached|hit your (?:usage )?limit|rate[_ ]limit(?:ed|_error| exceeded| reached)|429 too many requests|quota exceeded/i;
export const isRateLimited = (text) => String(text || "").trimEnd().split("\n").slice(-15).some((l) => RATE_LIMIT_RE.test(l));

// Provider messages such as "try again at 11:18 PM" or "try again at Dec 4th, 2026 11:09 PM" (local time).
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const hour24 = (h, ap) => (ap.toLowerCase() === "p" ? (h % 12) + 12 : h % 12);
export function parseRetryAt(text, now = new Date()) {
  const s = String(text || "");
  const dated = s.match(/try again at ([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\s+(\d{1,2}):(\d{2})\s*([ap])m\b/i);
  if (dated) {
    const month = MONTHS.indexOf(dated[1].slice(0, 3).toLowerCase());
    const [day, year, h, min] = [2, 3, 4, 5].map((i) => Number(dated[i]));
    if (month < 0 || day < 1 || day > 31 || h > 12 || min > 59) return null;
    return new Date(year, month, day, hour24(h, dated[6]), min).getTime();
  }
  const m = s.match(/try again at (\d{1,2}):(\d{2})\s*([ap])m\b/i);
  if (!m || Number(m[1]) > 12 || Number(m[2]) > 59) return null;
  const at = new Date(now);
  at.setHours(hour24(Number(m[1]), m[3]), Number(m[2]), 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

// Tracking issues list children as `- [ ] #12`; tick the ones that are closed. Returns { body, children }.
export function tickChecklist(body = "", isClosed) {
  const re = /^(\s*[-*] \[)([ xX])(\]\s*#(\d+))/gm;
  const children = [...body.matchAll(re)].map((m) => Number(m[4]));
  return { body: body.replace(re, (all, a, mark, rest, n) => (mark === " " && isClosed(Number(n)) ? `${a}x${rest}` : all)), children };
}
