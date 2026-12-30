// Whether a maintainer approved one commit of a PR. `supervisor approve`, the supervisor's review event and the
// supervisor ack confirmation use this one rule.
import { firstLine } from "../../shared/helpers.mjs";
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

// True when a maintainer's newest Approve/Request-changes review on commit `head` is an approval. Reads every page
// of the PR's reviews; a failed read throws, so the caller refuses (fail closed). Lives here (not in the engine or
// the gates) so the CLI and the gates reuse it without a module cycle.
export function liveApprovedOnHead(prNum, slug, head, maintainers, ghExec) {
  let out;
  try {
    out = ghExec(["api", `repos/${slug}/pulls/${prNum}/reviews`, "--paginate", "--jq", ".[] | [.user.login, .state, .commit_id] | @tsv"]);
  } catch (e) {
    throw new Error(`PR #${prNum} reviews could not be read: ${firstLine(e)}`, { cause: e });
  }
  const reviews = String(out || "").split("\n").map((l) => l.split("\t")).map(([login, state, commit]) => ({ login, state, commit }));
  return approvedOnHead(reviews, head, maintainers);
}
