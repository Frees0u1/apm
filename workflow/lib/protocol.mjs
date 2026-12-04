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

// item: { body, at, login, bot, approved?, changes? } — a comment, review or inline comment, oldest first or not.
// agents: provider names whose `[name]` prefix marks text an agent wrote under a person's login.
export function isAgentItem(item, agents = []) {
  const body = item.body || "";
  if (item.bot || ANY_MARKER_RE.test(body)) return true;
  return agents.some((a) => body.trimStart().toLowerCase().startsWith(`[${a.toLowerCase()}]`));
}
// GitHub logins are case-insensitive.
export const isMaintainer = (login, maintainers) => Boolean(login) && maintainers.some((m) => m.toLowerCase() === login.toLowerCase());
export const isSignalItem = (item, opts) => isMaintainer(item.login, opts.maintainers) && !isAgentItem(item, opts.agents);

const sorted = (items) => [...items].sort((a, b) => a.at.localeCompare(b.at));
const latestAt = (items, test) => items.reduce((at, i) => (test(i.body || "") && i.at > at ? i.at : at), "");
const latestPhase = (items) => latestAt(items, (b) => PHASE_RE.test(b));

// The newest maintainer signal after the newest phase marker, or null.
// opts: { maintainers, agents, approveCommand?, prAuthor?, headAt? } — prAuthor and headAt enable the approve
// command (default /approve) on a maintainer's own PR.
export function userSignal(items, opts) {
  const since = latestPhase(items);
  const fresh = sorted(items).filter((i) => i.at > since && isSignalItem(i, opts));
  const text = (i) => (i.body || "").trim();
  const selfPr = isMaintainer(opts.prAuthor, opts.maintainers);
  const command = (opts.approveCommand || "/approve").toLowerCase();
  const approveComment = (i) => text(i).toLowerCase() === command;
  if (fresh.some((i) => /(^|\s)\/reject\b/.test(i.body || ""))) return { action: "reject", at: fresh.at(-1).at };
  const land = fresh.filter((i) => i.approved || (selfPr && approveComment(i) && opts.headAt && i.at > opts.headAt));
  if (land.length) return { action: "land", at: land.at(-1).at };
  // A stale /approve (older than the head commit) is neither approval nor feedback.
  const said = fresh.filter((i) => i.changes || (text(i) && !approveComment(i)));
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

// The position of the issue's priority label in the catalog (listed highest first); no priority sorts last.
const priority = (issue, catalog) => {
  const order = catalog.filter((l) => l.group === "priority").map((l) => l.name);
  const ranks = inGroup(issue, catalog, "priority").map((n) => order.indexOf(n));
  return ranks.length ? Math.min(...ranks) : Infinity;
};

// Highest priority first, then lowest number; issues that depend on a still-open issue wait.
export function pickIssue(issues, openNumbers, dependsPattern, catalog) {
  if (!Array.isArray(catalog)) throw new Error("pickIssue needs the label catalog (config.labels)");
  const re = new RegExp(dependsPattern, "gi");
  const waits = (issue) => [...(issue.body || "").matchAll(re)].some((m) => openNumbers.has(Number(m[1])));
  return issues.filter((i) => !waits(i)).sort((a, b) => priority(a, catalog) - priority(b, catalog) || a.number - b.number)[0] || null;
}

// The model for an issue. A mode label decides alone: its model, else `default` (size is not consulted). Without a
// mode label, the size label's model, else `default`. Labels are looked up in `models` by full name or by the part
// after `Key:` (so `Size:S` matches `S`). An empty string means the provider's default.
export function modelFor(issue, models, catalog) {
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
