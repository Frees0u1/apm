// Whether a maintainer approved one commit of a PR. `supervisor approve` and the supervisor's review event use this one rule.
import { isMaintainer } from "./protocol.mjs";

// `reviews` are `{ login, state, commit }` rows in submission order (state is GitHub's review state). Only a maintainer's
// Approve or Request-changes review on commit `head` counts; the newest one decides (merge.mjs approvalOf).
export function approvedOnHead(reviews, head, maintainers) {
  const mine = (reviews || []).filter((r) => r.commit === head && ["APPROVED", "CHANGES_REQUESTED"].includes(r.state) && isMaintainer(r.login, maintainers));
  return mine.at(-1)?.state === "APPROVED";
}

// The same rows from a snapshot PR (`reviewItems`: `approved`/`changes` flags, ordered by time).
export function snapshotReviews(pr) {
  return (pr?.reviewItems || [])
    .filter((r) => r.approved || r.changes)
    .map((r) => ({ login: r.login, state: r.approved ? "APPROVED" : "CHANGES_REQUESTED", commit: r.commit }));
}
