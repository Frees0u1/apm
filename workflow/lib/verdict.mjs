// The verifier's verdict as a PR label (workflow/spec/labels.md, group verdict): Verdict:Pass or Verdict:Fail for the
// PR's current head, or neither. The verifier stays read-only; the workflow sets the label from its trusted report.
import { groupOf } from "./config.mjs";
import { VERDICT_LABELS } from "./protocol.mjs";
import { extractReport, trustedReport } from "./report.mjs";

export { VERDICT_LABELS };
export const VERDICT_NAMES = Object.values(VERDICT_LABELS);
// Statuses that complete a verification. needs-user is one too: the verdict waits on a decision, so neither label.
export const COMPLETED = ["pass", "fail", "needs-user"];

// The verdict for `head`: the newest trusted verifier report that checked exactly this commit ("pass", "fail"), or
// null. A report for another head (an older one arriving late, or one before a push) never counts. A needs-user
// without a head counts as one for this head: it can only clear a verdict, never set one, so the board never keeps a
// verdict the verifier has since put to the maintainer. items: comment items ({ body, at, login, bot }) from
// gh.issueItems, in any order (the sort is stable, so equal times keep GitHub's order).
// since: an ISO time; reports at or before it do not count (a design draft's verdict, once the draft is Ready).
export function verdictFor(items, head, config, since = null) {
  const last = verifiedFor(items, head, config, since);
  return last === "pass" || last === "fail" ? last : null;
}

// The status, timestamp and run id of the newest trusted verifier report that completed a verification of `head`:
// { status, at, run } or null when none did.
export function verdictInfoFor(items, head, config, since = null) {
  if (!head) return null;
  let last = null;
  for (const i of [...items].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
    if ((since && i.at <= since) || !trustedReport(i, config)) continue;
    const { report } = extractReport(i.body);
    if (report?.role !== "verifier" || !COMPLETED.includes(report.status)) continue;
    if (report.head === head || (report.status === "needs-user" && !report.head)) {
      last = { status: report.status, at: i.at ?? null, run: report.run ?? null };
    }
  }
  return last;
}

// The status of the newest trusted verifier report that completed a verification of `head`: "pass", "fail",
// "needs-user" (a needs-user without a head counts for any head), or null when none did. The engine's PendingReview
// rule uses it: a PR whose head has one needs no new verifier, even when the verdict is a question for the maintainer.
export function verifiedFor(items, head, config, since = null) {
  return verdictInfoFor(items, head, config, since)?.status ?? null;
}

// The label PR `pr` should carry and the labels to remove, given its labels and verdict. Only labels the repository
// lists (group verdict) are added; any verdict label is removed when it is not the one wanted.
export function verdictEdits(have, verdict, listed) {
  const want = verdict && listed.includes(VERDICT_LABELS[verdict]) ? VERDICT_LABELS[verdict] : null;
  return { want, add: want && !have.includes(want) ? want : null, remove: have.filter((l) => VERDICT_NAMES.includes(l) && l !== want) };
}

// Makes an open PR's verdict label match its current head. Run after a verifier report is posted, after a push
// (apm-flow pr-label), and by the dispatcher after a run on a PR. A repository that lists no verdict labels is left
// alone. Returns { verdict, label, head } (label: the one it carries now, or null; head: the PR head it was synced
// for), or null when skipped. A label already gone (another sync removed it) is not an error.
// A draft carries none: the verifier's verdict on a design draft is about the design, so once the draft is Ready for
// review (the maintainer accepted it, often at the same head) only reports after that count.
export function syncVerdict(gh, config, pr, retries = 2) {
  const listed = groupOf(config, "verdict");
  if (!listed.length) return null;
  const view = gh.json("pr", "view", String(pr), "--json", "state,isDraft,headRefOid,labels");
  if (view?.state !== "OPEN") return null;
  let verdict = null;
  if (!view.isDraft) {
    const items = gh.issueItems(pr);
    verdict = verdictFor(items, view.headRefOid, config);
    // Only when a label would be set: the newest time the PR left draft, which older reports predate.
    if (verdict) verdict = verdictFor(items, view.headRefOid, config, readySince(gh, pr));
  }
  const { want, add, remove } = verdictEdits((view.labels || []).map((l) => l.name), verdict, listed);
  if (add) {
    // A push can land between the read above and this write, and its own sync may already have cleared the label:
    // read the head once more and add only while it is still the one the verdict was derived for.
    const again = gh.json("pr", "view", String(pr), "--json", "headRefOid");
    if (again?.headRefOid && again.headRefOid !== view.headRefOid && retries > 0) return syncVerdict(gh, config, pr, retries - 1);
    gh.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${pr}/labels`, "-f", `labels[]=${add}`);
  }
  for (const l of remove) {
    try {
      gh.gh("api", "-X", "DELETE", `repos/{owner}/{repo}/issues/${pr}/labels/${encodeURIComponent(l)}`);
    } catch (e) {
      if (!/\b404\b/.test(String(e.stderr || e.message))) throw e;
    }
  }
  return { verdict, label: want, head: view.headRefOid };
}

function readySince(gh, pr) {
  const ready = gh.list(`repos/{owner}/{repo}/issues/${pr}/timeline?per_page=100`).filter((e) => e?.event === "ready_for_review").map((e) => e.created_at);
  return ready.sort().at(-1) ?? null;
}

// Re-syncs every open PR that carries a verdict label, so a push made outside the workflow (from the web, or a
// clone without pr-label) clears a verdict for an older head on the next dispatcher run or `apm-flow verdict`.
// Returns [{ pr, result } | { pr, error }]; a PR that fails is reported, the others still sync.
export function sweepVerdicts(gh, config) {
  const listed = groupOf(config, "verdict");
  const prs = new Set();
  for (const label of listed) {
    for (const p of gh.json("pr", "list", "--state", "open", "--label", label, "--limit", "200", "--json", "number") || []) prs.add(p.number);
  }
  return [...prs].sort((a, b) => a - b).map((pr) => {
    try {
      return { pr, result: syncVerdict(gh, config, pr) };
    } catch (e) {
      return { pr, error: String(e.stderr || e.message || "gh failed").trim().split("\n")[0] };
    }
  });
}

export const describeVerdict = (pr, r) => `PR #${pr}: ${r.label ?? "no verdict label"}${r.verdict && !r.label ? ` (verdict ${r.verdict}, label not listed)` : ""}`;
