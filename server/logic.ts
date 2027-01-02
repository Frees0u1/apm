import { ignore } from "../shared/ignore.mjs";
import { sameName } from "../shared/helpers.mjs";
import { hasMarker, phaseOf, planBlockOf, reportBlockOf } from "../shared/markers.mjs";
import { type Pr, type Repo, STALE_DESIGN, STALE_HEAD, VERDICT_LABELS, type Workflow } from "../shared/contracts.ts";
import { placePrReview, type PrPlacementEngine } from "../shared/review-placement.mjs";
import { compareQueue, labelNames } from "../shared/queue-order.mjs";
import { canonicalState } from "../shared/state-alias.mjs";
import { KNOWN_PROVIDERS } from "../shared/config-schema.mjs";

// The columns the engine takes work from, in the order it takes it (workflow/spec/states.md 1.1).
const QUEUE_STATES = { Ready: "ready", Backlog: "backlog" } as const;

// Orders one column: the listed numbers first, in the listed order, then every other item in queue order (priority,
// then lowest number). No list gives queue order only. Pure: every item stays, only its position changes.
export function orderQueueColumn<T extends { number: number; labels: { name: string }[] }>(items: T[], listed: number[] | null, catalog: { name: string; group: string }[]): T[] {
  const place = new Map((listed ?? []).map((n, k) => [n, k]));
  const byQueue = compareQueue(catalog);
  return [...items].sort((a, b) => {
    const pa = place.get(a.number);
    const pb = place.get(b.number);
    if (pa !== undefined || pb !== undefined) return pa === undefined ? 1 : pb === undefined ? -1 : pa - pb;
    return byQueue(a, b);
  });
}

// The Ready and Backlog items in dispatch order, each in the slots the column's items already hold: the items of the
// other states keep their positions. `stateOf` gives an item's state (the board's own rule).
export function orderQueueColumns<T extends { number: number; labels: { name: string }[] }>(
  items: T[], stateOf: (item: T) => string | null, order: { ready: number[]; backlog: number[] } | null, catalog: { name: string; group: string }[],
): T[] {
  const out = [...items];
  for (const [state, key] of Object.entries(QUEUE_STATES)) {
    const slots = items.flatMap((item, at) => (stateOf(item) === state ? [at] : []));
    const sorted = orderQueueColumn(slots.map((at) => items[at]), order?.[key as "ready" | "backlog"] ?? null, catalog);
    slots.forEach((at, k) => { out[at] = sorted[k]; });
  }
  return out;
}

// Pure functions with no gh dependency, so they are testable.

export type Check = { conclusion?: string; status?: string; state?: string; name?: string; context?: string };
export const result = (c: Check) => c.conclusion || c.state || c.status || "";
export const checksOf = (rollup: Check[]): Pr["checks"] => {
  if (!rollup.length) return "none";
  if (rollup.some((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(result(c)))) return "fail";
  return rollup.every((c) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(result(c))) ? "pass" : "pending";
};

// `have` holds the names as GitHub has them: an old state name (shared/state-alias.mjs) is removed like any other state.
export function labelEdits(states: string[], have: string[], to: string): string[] {
  const drop = have.filter((h) => h !== to && states.includes(canonicalState(h) as string));
  return [...(have.includes(to) ? [] : ["--add-label", to]), ...(drop.length ? ["--remove-label", drop.join(",")] : [])];
}

// The kit's state labels that mean "waiting on a maintainer" on a PR (workflow/spec/states.md): a code review, or a
// design draft. A draft carrying either one is a design review.
export const REVIEW_STATE = "PendingReview";
export const BLOCKED_STATE = "Blocked";
export const DESIGN_STATE = "DesignReview";
export const WORKING_STATE = "Working";

// Issue numbers linked to a PR: from its branch name (matching branchPrefix) and closing keywords in its body
// (`Closes #72`, `Fixes owner/repo#72`, etc.). Same-repository references only.
export function prLinkedIssues(repo: string, headRefName: string, body: string, branchPrefix: string): number[] {
  const out: number[] = [];
  const add = (n: number) => { if (Number.isSafeInteger(n) && n > 0 && !out.includes(n)) out.push(n); };
  if (branchPrefix && headRefName.startsWith(branchPrefix)) {
    const rest = headRefName.slice(branchPrefix.length);
    if (/^\d+$/.test(rest)) add(Number(rest));
  }
  const want = repo.toLowerCase();
  for (const m of body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+(?:(?:([\w.-]+\/[\w.-]+))?#(\d+)|https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+))\b/gi)) {
    const targetRepo = m[1] || m[3];
    if (targetRepo && targetRepo.toLowerCase() !== want) continue;
    add(Number(m[2] || m[4]));
  }
  return out;
}

type Review = { author: { login: string } | null; state: string; commit?: { oid: string } | null };
const myVerdict = (reviews: Review[], me: string) =>
  reviews.filter((r) => sameName(r.author?.login, me) && (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED")).at(-1);

// My latest verdict is Changes requested (comments are not verdicts).
export const changesRequested = (reviews: Review[], me: string) => myVerdict(reviews, me)?.state === "CHANGES_REQUESTED";

// The verifier's verdict from a PR's labels (VERDICT_LABELS): pass, fail, or null for neither. Both labels (a
// half-done relabel) count as fail, so a failure is never hidden.
export function verdictOf(labels: string[]): "pass" | "fail" | null {
  if (labels.includes(VERDICT_LABELS.fail)) return "fail";
  return labels.includes(VERDICT_LABELS.pass) ? "pass" : null;
}

// Who may author a report the board shows: the signed-in user, the maintainers and, with `identity: app`, the App's bot
// (its login with or without the `[bot]` suffix). Lower case. Same rule as isTrustedActor in workflow/lib/protocol.mjs.
export const trustedLogins = (people: string[], appSlug = "") =>
  [...people, ...(appSlug ? [appSlug, `${appSlug}[bot]`] : [])].map((p) => p.toLowerCase());

// The comment the quick summary shows as the latest verdict. A trusted author's verifier apm:report on the PR's current
// head, pass or fail, whose status agrees with the PR's Verdict label (the engine sets the label from trusted reports,
// so a stale or disagreeing report is skipped); the newest wins. A trusted verifier needs-user posted after it wins over
// it (the engine cleared the label). Only when the head has no such report, the newest comment that is not an apm:report
// and whose whole body matches the repository's verdictPattern: reports always match it, so they stay out of the fallback.
export function verdictComment(
  comments: { body: string; author?: { login: string } | null }[], headRefOid: string, labels: string[], re: RegExp, trusted: string[],
): string | null {
  const label = verdictOf(labels);
  const reports = comments.flatMap((c) => {
    if (!hasMarker(c.body, "report") || !trusted.includes((c.author?.login ?? "").toLowerCase())) return [];
    const r = reportBlockOf(c.body);
    return r?.role === "verifier" ? [{ c, status: r.status, head: r.head }] : [];
  });
  const decided = reports.filter((r) => (r.status === "pass" || r.status === "fail") && r.head === headRefOid && (!label || r.status === label));
  const newest = decided.at(-1);
  if (newest) {
    const asked = reports.slice(reports.indexOf(newest) + 1).filter((r) => r.status === "needs-user").at(-1);
    return (asked ?? newest).c.body;
  }
  return comments.filter((c) => !hasMarker(c.body, "report") && re.test(c.body)).at(-1)?.body ?? null;
}

// A card's verdict (Pr.verdict): null when the repository lists no verdict label, which turns verdicts off
// (workflow/spec/labels.md), so stray labels place nothing and no shield shows; else pass, fail or none.
export const cardVerdict = (repoLabels: { group: string }[], labels: string[]) =>
  repoLabels.some((l) => l.group === "verdict") ? verdictOf(labels) ?? "none" : null;

// The Reviews column. `states` are the PR's state labels; empty in a repository whose workflow does
// not use the kit's PendingReview label (the caller decides), so its PRs are placed as outside the workflow.
// Pending merge: approved at the head commit, by my Approve review or, on my own PR, my approve comment (selfOk). An
// approval covers the commit it was given on (workflow/spec/states.md §3.1): once the head moves, the PR waits on
// review again. Without a head, or a review without a commit field (older data), an approval counts as before.
// Drafts: a draft labeled DesignReview or PendingReview is a design review (To review), any other is Working; the
// verdict does not move them.
// The verdict (its Verdict:* label, which the workflow keeps to the head commit) places a PR that waits on review or
// on a revision: one labeled PendingReview or Working, or with no state label. Fail: Revise. Pass: To review, unless
// my change request is on the head. Neither: PendingReview or no state label is To review. A Changes requested
// verdict does not hold a PR labeled PendingReview back: the label says when it waits again. Otherwise it waits on
// the author until new commits arrive. Other labels (Blocked, DesignReview after Accept) keep their meaning:
// Working.
// A PR placed to review while its implementer runs a turn on it (a ci-fix, a review fix, a sync) is not ready for the
// maintainer: it is being revised. Only the review column changes; a PR to merge stays where it is.
// The engine is still preparing a PR for the maintainer while its reviewers are not all in, their findings are not
// sent, or a review fix is queued or running (mirrors the reviewer gate, engine/reviews.mjs reviewHold).
export function enginePreparing(b: { turn?: { kind?: string } | null; inbox?: { kind?: string }[] } | null | undefined, r: { planned?: number; sent?: boolean | null; slots?: { status: string }[] } | null | undefined): boolean {
  if (b?.turn?.kind === "review-fix" || b?.inbox?.some((e) => e.kind === "review-fix")) return true;
  return !!r?.planned && ((r.slots ?? []).some((s) => !["returned", "skipped"].includes(s.status)) || !r.sent);
}
export const columnWhileTurn = (column: Pr["column"], turnActive: boolean): Pr["column"] => (column === "review" && turnActive ? "revise" : column);

// The PR is approved at its head: my Approve review on the head commit (or one without a commit field, older data), or
// my approve comment on my own PR (selfOk).
function approvedAtHead(p: { reviews: Review[]; headRefOid?: string }, me: string, selfOk = false): boolean {
  const mine = myVerdict(p.reviews, me);
  const current = !p.headRefOid || mine?.commit === undefined || mine.commit?.oid === p.headRefOid;
  return selfOk || (mine?.state === "APPROVED" && current);
}

export function prColumn(
  p: {
    number?: number;
    isDraft: boolean;
    reviews: Review[];
    headRefOid?: string;
    states?: string[];
    checks?: Pr["checks"];
    conflicting?: boolean;
    manual?: boolean;
    managed?: boolean;
    blocked?: boolean;
    engine?: PrPlacementEngine | null;
  },
  me: string, selfOk = false, verdict: "pass" | "fail" | "none" | null = null,
): Pr["column"] {
  const states = p.states ?? [];
  const mine = myVerdict(p.reviews, me);
  const approved = approvedAtHead(p, me, selfOk);
  const unrevised = mine?.state === "CHANGES_REQUESTED" && (!p.headRefOid || !mine.commit || mine.commit.oid === p.headRefOid);
  const managed = p.managed ?? (states.length > 0 || Boolean(p.engine));
  return placePrReview({
    pr: p.number ?? 0,
    headSha: p.headRefOid ?? null,
    isDraft: p.isDraft,
    states,
    blocked: p.blocked,
    manual: p.manual,
    managed,
    checks: p.checks ?? "none",
    conflicting: p.conflicting,
    verdict,
    approved,
    changesRequested: unrevised,
    engine: p.engine ?? null,
  }).column;
}

// gh's stderr when there is no usable login: no account at all, or the configured ghUser is not logged in.
export const signedOut = (stderr: string) => /gh auth login|no oauth token found/i.test(stderr);

// gh --paginate --jq prints one JSON object per line. Most recently pushed first, never-pushed last, capped.
// shortcut: repos beyond the cap are reachable only by typing owner/name; move search to the server if accounts that large appear.
export function parseRepos(stdout: string, cap = 1000): Repo[] {
  const repos = stdout.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Repo);
  return repos.sort((a, b) => (b.pushedAt ?? "").localeCompare(a.pushedAt ?? "")).slice(0, cap);
}

// Fills {reason} and {needed} in one pass, so text the user typed is never itself substituted.
export const renderTemplate = (template: string, v: { reason: string; needed: string }) =>
  template.replace(/\{(reason|needed)\}/g, (_, k: "reason" | "needed") => v[k].trim());

// The newest comment whose first line matches the marker, with that line removed. Comments come oldest first.
export function blockerOf<T extends { body: string }>(comments: T[], marker: RegExp): T | null {
  const hit = comments.findLast((c) => marker.test(c.body.split("\n", 1)[0].trim()));
  return hit ? { ...hit, body: hit.body.split("\n").slice(1).join("\n").trim() } : null;
}

// Per-repository results merged: items from those that loaded and an error for each that did not.
// When every repository fails, that is the board's failure, so the real reason (e.g. gh signed out) is thrown.
export function mergeRepos<T>(repos: string[], results: PromiseSettledResult<T[]>[]): { items: T[]; errors: { repo: string; message: string }[] } {
  const items: T[] = [];
  const errors: { repo: string; message: string }[] = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") items.push(...r.value);
    else errors.push({ repo: repos[i], message: r.reason instanceof Error ? r.reason.message : String(r.reason) });
  });
  if (repos.length && errors.length === repos.length) throw (results[0] as PromiseRejectedResult).reason;
  return { items, errors };
}

// The opening of an issue body for context: HTML comments, tags and images removed (image alt text kept),
// whole paragraphs up to `max` characters. The card's first-line preview is taken from this, already clean.
export function bodyExcerpt(body: string, max = 600): string | null {
  const text = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<img\b[^>]*\balt="([^"]*)"[^>]*>/gi, "$1")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length <= max) return text || null;
  let out = "";
  for (const p of text.split(/\n\s*\n/)) {
    if (out.length + p.length + 2 > max) break;
    out = out ? `${out}\n\n${p}` : p;
  }
  return out || `${text.slice(0, max).trimEnd()}…`;
}

// gh api prints GitHub's JSON error body on stdout and only a summary ("gh: Unprocessable Entity (HTTP 422)") on
// stderr. Prefer the body's specific reasons: errors[] (strings or { message }), else its message, else stderr.
export function ghErrorText(stderr: string, stdout = ""): string {
  let body: { message?: unknown; errors?: unknown } | null = null;
  try {
    body = JSON.parse(stdout);
  } catch (e) {
    ignore("stdout is not a JSON error body: use stderr", e);
  }
  const errors = Array.isArray(body?.errors)
    ? body.errors.map((e) => (typeof e === "string" ? e : typeof e?.message === "string" ? e.message : "")).filter(Boolean)
    : [];
  if (errors.length) return errors.join("; ");
  if (typeof body?.message === "string" && body.message) return body.message;
  return stderr.trim();
}

// An own PR counts as approved when my newest comment that is exactly the command (trimmed, any case) is newer
// than the head commit; new commits after it put the PR back to review, like a review pinned to a commit.
export function selfApproved(
  comments: { author: { login: string } | null; body: string; createdAt: string }[],
  me: string, command: string, headDate: string,
): boolean {
  const cmd = command.trim().toLowerCase();
  if (!cmd) return false;
  const mine = comments.filter((c) => sameName(c.author?.login, me) && c.body.trim().toLowerCase() === cmd);
  const last = mine.at(-1);
  return !!last && Date.parse(last.createdAt) > Date.parse(headDate);
}

type Comment = { author: { login: string } | null; body: string; createdAt: string };
export type PrDetail = { comments: Comment[]; commits: { oid: string; committedDate: string }[] };

// A PR's Reviews column (repoPrs) and whether it is approved at its head (Pr.approved, the For you placement input).
// Comments and commits are read only where they can move the card: my own PRs, placed by my self-approve comment. The
// verdict comes from the PR's labels, so it needs no read. A failed read leaves the card where its labels and reviews
// put it, not the repository's board empty.
export async function placePr(
  p: {
    number?: number;
    isDraft: boolean;
    headRefOid: string;
    reviews: Review[];
    states: string[];
    verdict: "pass" | "fail" | "none" | null;
    checks?: Pr["checks"];
    conflicting?: boolean;
    manual?: boolean;
    managed?: boolean;
    blocked?: boolean;
    engine?: PrPlacementEngine | null;
  },
  { me, mine, selfApprove }: { me: string; mine: boolean; selfApprove: string | null },
  read: () => Promise<PrDetail>,
): Promise<{ column: Pr["column"]; approved: boolean }> {
  let selfOk = false;
  if (mine && !!selfApprove && !p.isDraft) {
    const d = await read().catch((e) => { ignore("PR detail unreadable; the PR is not treated as self-approved", e); return null; });
    const head = d && (d.commits.find((c) => c.oid === p.headRefOid) ?? d.commits.at(-1));
    if (d && head) selfOk = selfApproved(d.comments, me, selfApprove, head.committedDate);
  }
  return { column: prColumn(p, me, selfOk, p.verdict), approved: approvedAtHead(p, me, selfOk) };
}

// The newest phase marker on a PR says which phase it is in; the phase list and the reading of a comment's leading
// marker lines are shared with the CLI (shared/markers.mjs).
export const newestPhase = (comments: { body: string }[]) =>
  comments.map((c) => phaseOf(c.body)).filter(Boolean).at(-1) ?? null;

// Since when a design draft waits for the maintainer: the time of its newest apm:design-review marker, or null when the
// newest phase marker is another one (or none), so an accepted or revised-over design shows no wait.
// A maintainer comment after that marker means the maintainer already answered, so the draft no longer waits for them.
export function designSinceOf(comments: { body: string; createdAt: string; login?: string }[], isMaintainer: (login: string) => boolean = () => false): string | null {
  const last = comments.filter((c) => phaseOf(c.body)).at(-1);
  if (!last || phaseOf(last.body) !== "design-review") return null;
  return comments.some((c) => c.createdAt > last.createdAt && c.login && isMaintainer(c.login)) ? null : last.createdAt;
}

// Whether a PR can show the design wait at all: an open design draft (draft, DesignReview) that is not Blocked and that
// no engine work covers: a live, queued or suspended run on it or its issues, or a bound turn, wait or queued message.
export function designMayWait(p: {
  isDraft: boolean; blocked: boolean; labels: string[]; pr: number; issues: number[];
  runs: { state: string; ref?: { issue?: number | null; pr?: number | null } | null }[];
  queued: { issue?: number | null; pr?: number | null; job?: { issue?: number | null; pr?: number | null } | null }[];
  binding?: { turn?: unknown; wait?: unknown; inbox?: unknown[] } | null;
}): boolean {
  if (!p.isDraft || p.blocked || !p.labels.includes("DesignReview")) return false;
  const mentions = (ref: { issue?: number | null; pr?: number | null } | null | undefined) => ref?.pr === p.pr || (ref?.issue != null && p.issues.includes(ref.issue));
  const busy = p.runs.some((r) => ["starting", "running", "waiting-permission", "awaiting-decision", "suspended"].includes(r.state) && mentions(r.ref))
    || p.queued.some((j) => mentions(j.job ?? j))
    || Boolean(p.binding?.turn || p.binding?.wait || p.binding?.inbox?.length);
  return !busy;
}

// Why Accept on a design review is refused, or null (board.ts acceptDesign). Accepting is marking the draft Ready for
// review, which counts only when the newest phase marker is apm:design-review (design-ok). A PR that is no longer a
// draft is accepted already, or an ordinary code review: refused, except an accepted design whose label move failed
// (still labeled DesignReview or PendingReview, newest marker still apm:design-review), where only the label moves.
// An ordinary code review's newest marker is apm:awaiting-approval, so Accept never relabels it.
export function acceptRefusal(
  pr: { number: number; isDraft: boolean; state: string; headRefOid: string; labels: string[]; comments: { body: string }[] },
  headSha: string,
): string | null {
  const n = pr.number;
  if (pr.state !== "OPEN") return `#${n} is no longer open.`;
  const designed = newestPhase(pr.comments) === "design-review";
  if (!pr.isDraft && !designed) {
    // Ready for review but still labeled DesignReview: the design was accepted already; only the agent's handover or an approval moves it on.
    return pr.labels.includes(DESIGN_STATE)
      ? `#${n} was already accepted (it is ready for review). It waits for the agent's handover or for your approval.`
      : `#${n} is already ready for review.`;
  }
  const waiting = pr.labels.includes(DESIGN_STATE) || pr.labels.includes(REVIEW_STATE);
  if (!waiting) return pr.isDraft ? `#${n} is not waiting on design review any more. Refresh the board.` : `#${n} is already ready for review.`;
  if (pr.headRefOid !== headSha) return STALE_DESIGN;
  if (!designed) return `#${n} has no design draft posted for review (its newest agent marker is not apm:design-review), so accepting would not start the implementation.`;
  return null;
}

// Request changes is pinned to the head the user saw, like Approve: refuse a blank message, your own PR and a moved head.
// A merged or closed PR is refused here too, so a review never lands on it and reads as revise feedback; a refusal
// by GitHub itself still reaches the user through ghErrorText.
export function requestChangesRefusal(pr: { number: number; state: string; author: string; me: string; head: string }, headSha: string, body: string): string | null {
  if (!body.trim()) return "Write what to change.";
  if (pr.state.toLowerCase() !== "open") return `#${pr.number} is no longer open.`;
  if (sameName(pr.author, pr.me)) return "You can't request changes on your own pull request.";
  if (pr.head !== headSha) return STALE_HEAD;
  return null;
}
export const requestChangesPayload = (head: string, body: string) => JSON.stringify({ commit_id: head, event: "REQUEST_CHANGES", body: body.trim() });

// owner/name from a GitHub remote URL (https or ssh); null for any other host.
export function remoteRepo(url: string): string | null {
  const m = /^(?:[\w+.-]+:\/\/)?(?:[^@/\s]+@)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

// Whether an open issue holds a plan the engine still counts: the Planned chip on a Tasks card. It reads one snapshot
// issue (items: its comments; lastEditedAt and editor: its body's last edit), so it costs no GitHub call. It follows
// `planState` in workflow/lib/plan.mjs (spec: workflow/spec/states.md "Plans"): the newest plan comment from a trusted
// actor (a maintainer, or the App's bot with `appSlug`) must lead with `<!-- apm:plan -->` and hold a plan block of the
// right shape, and nothing after it makes it stale (a maintainer comment, a `stage-accepted` record, a body edit by a
// maintainer or an unknown editor, a size label that differs from the plan's). The shape rules of the block are the
// ones `validatePlan` checks, except `review.criticalPaths` and `check`. A comment list the snapshot cut short
// (`complete: false`) may lack the plan or a later comment, so it gives no plan.
export type PlanIssue = {
  number: number; labels: { name: string }[]; items: { body: string; at: string; login: string; bot: boolean }[];
  complete?: boolean; lastEditedAt?: string | null; editor?: string | null; editorBot?: boolean;
};
const PLAN_KEYS = ["v", "size", "ac", "nonGoals", "paths", "review", "children", "check", "browser"];
const texts = (v: unknown, min = 0) => Array.isArray(v) && v.length >= min && v.every((s) => typeof s === "string" && s.trim());
function reviewShapeOk(r: { reviewers?: unknown; why?: unknown } | null | undefined): boolean {
  if (!r || typeof r !== "object" || Array.isArray(r) || !Array.isArray(r.reviewers) || typeof r.why !== "string" || !r.why.trim()) return false;
  if (Object.keys(r).some((k) => !["reviewers", "why"].includes(k))) return false;
  return r.reviewers.every((x: { focus?: unknown; paths?: unknown } | null) => !!x && typeof x === "object" && typeof x.focus === "string" && !!x.focus.trim() && texts(x.paths, 1) && Object.keys(x).every((k) => ["focus", "paths"].includes(k)));
}
function planShapeOk(p: Record<string, unknown>, sizes: string[]): boolean {
  const size = typeof p.size === "string" ? sizes.find((s) => s === p.size || s.split(":").pop() === p.size) : undefined;
  if (!size || p.v !== 1 || Object.keys(p).some((k) => !PLAN_KEYS.includes(k))) return false;
  if (!texts(p.ac, 1) || !texts(p.nonGoals) || !texts(p.paths, 1)) return false;
  if (p.check !== undefined && !(typeof p.check === "string" && /^(lint|type|test|doctor|api|none):\s*\S/.test(p.check))) return false;
  if (p.browser !== undefined && typeof p.browser !== "boolean") return false;
  const split = size === sizes.at(-1);
  if (split ? !Array.isArray(p.children) || p.children.length < 2 : p.children !== undefined) return false;
  return reviewShapeOk(p.review as { reviewers?: unknown; why?: unknown } | null | undefined);
}
export function hasCurrentPlan(issue: PlanIssue, config: Pick<Workflow, "maintainers" | "appSlug" | "labels">, repo: string): boolean {
  if (issue.complete === false) return false;
  const owner = repo.split("/")[0];
  const maintainers = config.maintainers.map((m) => (m === "@owner" ? owner : m));
  const isMaintainer = (login: string) => !!login && maintainers.some((m) => sameName(m, login));
  const trusted = (login: string, bot: boolean) => isMaintainer(login) || (!!config.appSlug && bot && sameName(login, `${config.appSlug}[bot]`));
  const sizes = config.labels.filter((l) => l.group === "size").map((l) => l.name);
  const sizeNames = sizes.length ? sizes : ["Size:S", "Size:M", "Size:L"];
  const items = issue.items ?? [];
  const item = items.filter((i) => hasMarker(i.body, "plan") && trusted(i.login, i.bot)).sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  if (!item) return false;
  const plan = planBlockOf(item.body);
  if (!plan || !planShapeOk(plan, sizeNames)) return false;
  // A maintainer's own words (not an agent's text under their login), or the engine's record of an accepted stage.
  // Under `identity: human` an agent writes under the maintainer's login with a `[provider]` prefix (isAgentItem in workflow/lib/protocol.mjs).
  const agentText = (i: { body: string; bot: boolean }) => i.bot || /^\s*<!-- [\w-]+:[\w-]+/.test(i.body)
    || KNOWN_PROVIDERS.some((p) => i.body.trimStart().toLowerCase().startsWith(`[${p}]`));
  const newer = items.some((i) => i.at > item.at && (i.body || "").trim()
    && ((isMaintainer(i.login) && !agentText(i)) || (hasMarker(i.body, "stage-accepted") && trusted(i.login, i.bot))));
  if (newer) return false;
  const planned = sizeNames.find((s) => s === plan.size || s.split(":").pop() === plan.size);
  const split = planned === sizeNames.at(-1);
  const edited = !!issue.lastEditedAt && issue.lastEditedAt > item.at
    && (!issue.editor || isMaintainer(issue.editor) || (!split && trusted(issue.editor, !!issue.editorBot)));
  if (edited) return false;
  const labeled = labelNames(issue).find((n) => sizeNames.includes(n));
  return !labeled || labeled === planned;
}
