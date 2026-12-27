// How the engine ties a PR to an issue beyond its branch name (workflow/spec/merge.md, "A PR outside the agent branch
// scheme"). The branch is the only link that binds an implementer; a closing reference is a weaker, read-only link that
// gives the PR a verifier and a verdict gate but never an implementer, a sync-main or a push.

import { hasManualLabel, issueFromBranch } from "../protocol.mjs";

// Whether a PR's title or body refers to the issue without closing it: `Refs #n`, `References #n`, `Part of #n`,
// `Follow-up to #n` in either, or `(#n)` in the title.
export function refersTo(text, n, { title = "" } = {}) {
  const num = String(n);
  const ref = new RegExp(`\\b(?:refs?|references?|part of|follow[- ]?up to)\\s*:?\\s+(?:#\\d+\\s*(?:,|and|&)\\s*)*#${num}\\b`, "i");
  return ref.test(`${title}\n${text ?? ""}`) || new RegExp(`\\(#${num}\\)`).test(title);
}

// { issue, via: "branch" | "closes" | null } for one PR of the snapshot.
//   branch: the branch is `<branchPrefix><n>` (the issue need not be open or in the snapshot);
//   closes: the branch maps to no issue, and the PR closes exactly one open issue that no other open PR links (by its
//           branch or by a closing reference of its own);
//   null:   neither.
export function prLink(pr, snap, config) {
  const n = config?.branchPrefix ? issueFromBranch(config.branchPrefix, pr?.headRefName) : null;
  if (n) return { issue: n, via: "branch" };
  const open = new Set((snap?.issues || []).map((i) => i.number));
  const closes = [...new Set(pr?.closes || [])].filter((c) => open.has(c));
  if (closes.length !== 1) return { issue: null, via: null };
  const [issue] = closes;
  const taken = (snap?.prs || []).some((o) => o.number !== pr.number && !o.isDraft && (
    (config?.branchPrefix && issueFromBranch(config.branchPrefix, o.headRefName) === issue) || (o.closes || []).includes(issue)));
  return taken ? { issue: null, via: null } : { issue, via: "closes" };
}

// The open PR an issue's handover belongs to, from a list of open PRs (gh `pr list` or the snapshot): the PR on the
// branch `<branchPrefix><issue>` first, else the one PR that closes the issue (`closes` or `closingIssuesReferences`).
// A cross-repository PR never counts. Null when there is none, or when several closing PRs leave it ambiguous.
// `preferDraft` (a design-review handover) and `preferDraft: false` narrow several candidates by their draft state.
export function openPrForIssue(prs, issue, config, { preferDraft = null } = {}) {
  const open = (prs || []).filter((p) => p && !p.isCrossRepository);
  const pick = (list) => {
    if (list.length <= 1) return list[0] ?? null;
    const narrowed = preferDraft == null ? list : list.filter((p) => Boolean(p.isDraft) === preferDraft);
    return narrowed.length === 1 ? narrowed[0] : null;
  };
  const prefix = config?.branchPrefix;
  const onBranch = prefix ? pick(open.filter((p) => issueFromBranch(prefix, p.headRefName) === issue)) : null;
  if (onBranch) return onBranch;
  // Like prLink: a PR on another issue's branch belongs to that issue, even when it also closes this one.
  const closing = open.filter((p) => !(prefix && issueFromBranch(prefix, p.headRefName))).filter((p) => (p.closes || (p.closingIssuesReferences?.nodes ?? p.closingIssuesReferences ?? []).map((c) => c.number ?? c)).includes(issue));
  return pick(closing);
}

// Whether the PR's branch maps to no issue and it closes an open issue that is not Manual, whoever else names that
// issue. The merge gate uses this, not prLink: another PR appearing on the issue later must never lift the verdict
// requirement. Manual work gets no verifier (nothing could clear the hold), so a Manual PR, or one that closes only
// Manual issues, needs no verdict (workflow/spec/merge.md).
export function closesOpenIssue(pr, snap, config) {
  if (config?.branchPrefix && issueFromBranch(config.branchPrefix, pr?.headRefName)) return false;
  if (hasManualLabel(pr)) return false;
  const closes = new Set(pr?.closes || []);
  return (snap?.issues || []).some((i) => closes.has(i.number) && !hasManualLabel(i));
}

// Whether the PR is exempt from the verdict because of Manual: it, or an open issue it closes, is Manual.
export function manualWaiver(pr, snap) {
  const closes = new Set(pr?.closes || []);
  return hasManualLabel(pr) || (snap?.issues || []).some((i) => closes.has(i.number) && hasManualLabel(i));
}

// Open, non-draft PRs that work on the same issue: Map(pr number -> the other PRs' numbers, ascending). Two PRs are
// duplicates when they are linked to the same issue (by branch or closing reference), or when one is linked to an issue
// and the other to that issue's direct child. PRs on two children of one parent are not: a split's slices are separate work.
export function duplicateOf(snap, config) {
  const parentOf = new Map((snap?.issues || []).map((i) => [i.number, i.parent ?? null]));
  const keysOf = (pr) => {
    const n = config?.branchPrefix ? issueFromBranch(config.branchPrefix, pr.headRefName) : null;
    return new Set([n, ...(pr.closes || [])].filter(Boolean));
  };
  const related = (ka, kb) => ka === kb || parentOf.get(ka) === kb || parentOf.get(kb) === ka;
  const prs = (snap?.prs || []).filter((p) => !p.isDraft).map((p) => ({ number: p.number, keys: keysOf(p) }));
  const out = new Map();
  for (const a of prs) {
    const others = prs.filter((b) => b.number !== a.number && [...a.keys].some((ka) => [...b.keys].some((kb) => related(ka, kb)))).map((b) => b.number).sort((x, y) => x - y);
    if (others.length) out.set(a.number, others);
  }
  return out;
}
