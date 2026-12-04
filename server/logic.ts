import type { Pr, Repo } from "../shared/contracts";

// Pure functions with no gh dependency, so they are testable.

export type Check = { conclusion?: string; status?: string; state?: string; name?: string; context?: string };
export const result = (c: Check) => c.conclusion || c.state || c.status || "";
export const checksOf = (rollup: Check[]): Pr["checks"] => {
  if (!rollup.length) return "none";
  if (rollup.some((c) => ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED"].includes(result(c)))) return "fail";
  return rollup.every((c) => ["SUCCESS", "NEUTRAL", "SKIPPED"].includes(result(c))) ? "pass" : "pending";
};

export function labelEdits(states: string[], have: string[], to: string): string[] {
  const drop = states.filter((s) => s !== to && have.includes(s));
  return [...(have.includes(to) ? [] : ["--add-label", to]), ...(drop.length ? ["--remove-label", drop.join(",")] : [])];
}

// The kit's state labels that mean "waiting on a maintainer" on a PR (workflow/spec/states.md): a code review, or a
// design draft. A draft carrying either one is a design review.
export const REVIEW_STATE = "PendingReview";
export const DESIGN_STATE = "PendingDesign";
export const WORKING_STATE = "Working";

type Review = { author: { login: string } | null; state: string; commit?: { oid: string } | null };
const verdictOf = (reviews: Review[], me: string) =>
  reviews.filter((r) => r.author?.login.toLowerCase() === me.toLowerCase() && (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED")).at(-1);

// My latest verdict is Changes requested (comments are not verdicts).
export const changesRequested = (reviews: Review[], me: string) => verdictOf(reviews, me)?.state === "CHANGES_REQUESTED";

// The Reviews column (issue #27). `states` are the PR's state labels; empty in a repository whose workflow does not
// use the kit's PendingReview label (the caller decides), so its PRs are placed as outside the workflow.
// Pending merge: approved at the head commit, by my Approve review or, on my own PR, my approve comment (selfOk). An
// approval covers the commit it was given on (workflow/spec/states.md §3.1): once the head moves, the PR waits on
// review again. Without a head, or a review without a commit field (older data), an approval counts as before.
// To review: an open PR labeled PendingReview (code review), a draft labeled PendingDesign or PendingReview (design
// review), or an open PR with no state label. A Changes requested verdict does not hold a PR labeled PendingReview
// back: the label says when it waits again. Otherwise it waits on the author until new commits arrive. A PR whose
// latest verifier verdict passed after its head commit (passed, see verdictPassed) and still labeled Working waits on
// review too: a revise that did not move its label (issue #27). Other labels (PendingDesign after Accept, Blocked)
// keep their meaning. Working: the rest.
export function prColumn(
  p: { isDraft: boolean; reviews: Review[]; headRefOid?: string; states?: string[] },
  me: string, selfOk = false, passed = false,
): Pr["column"] {
  const states = p.states ?? [];
  const mine = verdictOf(p.reviews, me);
  const current = !p.headRefOid || mine?.commit === undefined || mine.commit?.oid === p.headRefOid;
  if (p.isDraft) return states.includes(DESIGN_STATE) || states.includes(REVIEW_STATE) ? "review" : "working";
  if (selfOk || (mine?.state === "APPROVED" && current)) return "merge";
  if (states.includes(REVIEW_STATE)) return "review";
  // My change request on the head still waits on the author (a review without a commit counts as on it), even
  // after an earlier passing verdict.
  const unrevised = mine?.state === "CHANGES_REQUESTED" && (!p.headRefOid || !mine.commit || mine.commit.oid === p.headRefOid);
  if (unrevised) return "working";
  return (passed && states.includes(WORKING_STATE)) || !states.length ? "review" : "working";
}

// The verifier's verdict is its report, a comment starting with `<!-- apm:report -->` whose ```apm-report block has role
// verifier (workflow/spec/report.md). Only trusted authors count, as in the kit's trustedReport; anyone else could
// forge one. The latest verdict (pass, fail or needs-user; `failed` means it could not finish) counts only when it is
// newer than the head commit, like an approval. Comments come oldest first; the last block in a comment counts.
// shortcut: "newer" compares with the head's commit date, as selfApproved does; the report names no commit to match.
const VERDICTS = ["pass", "fail", "needs-user"];
export function verdictPassed(
  comments: { body: string; createdAt: string; author: { login: string } | null }[],
  headDate: string, trusted: (login: string) => boolean,
): boolean {
  let last: { status: string; at: string } | null = null;
  for (const c of comments) {
    if (!c.author || !trusted(c.author.login) || !c.body.trimStart().startsWith("<!-- apm:report -->")) continue;
    const block = [...c.body.replace(/\r\n?/g, "\n").matchAll(/```apm-report[ \t]*\n([\s\S]*?)\n?```/g)].at(-1);
    if (!block) continue;
    try {
      const r = JSON.parse(block[1]);
      if (r?.role === "verifier" && VERDICTS.includes(r.status)) last = { status: r.status, at: c.createdAt };
    } catch {
      // not a valid report
    }
  }
  return last?.status === "pass" && Date.parse(last.at) > Date.parse(headDate);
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
  } catch {
    // not a JSON error body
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
  const mine = comments.filter((c) => c.author?.login.toLowerCase() === me.toLowerCase() && c.body.trim().toLowerCase() === cmd);
  const last = mine.at(-1);
  return !!last && Date.parse(last.createdAt) > Date.parse(headDate);
}

// owner/name from a GitHub remote URL (https or ssh); null for any other host.
export function remoteRepo(url: string): string | null {
  const m = /^(?:[\w+.-]+:\/\/)?(?:[^@/\s]+@)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}
