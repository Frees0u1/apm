import assert from "node:assert/strict";
import test from "node:test";
import { settlePr } from "../workflow/lib/dispatch.mjs";
import { ensureReviewer, hasRequestedReviewer, intendedReviewer } from "../workflow/lib/ops.mjs";

// A fake gh: `view` answers `gh pr view`, `post` answers the requested_reviewers POST (or throws), and every call is recorded.
function fakeGh({ view, post } = {}) {
  const calls = [];
  const states = [];
  const json = (...args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") {
      if (view instanceof Error) throw view;
      return view;
    }
    if (args[0] === "api" && args.includes("POST")) {
      if (post instanceof Error) throw post;
      return post ?? null;
    }
    return null;
  };
  return { calls, states, json, setState: (n, _s, to) => states.push([n, to]) };
}

const config = { maintainers: ["Frees0u1", "other"] };
const posts = (gh) => gh.calls.filter((c) => c[0] === "api" && c.includes("POST"));
const open = (extra = {}) => ({ state: "OPEN", isDraft: false, author: { login: "apm-bot[bot]" }, reviewRequests: [], ...extra });

test("intendedReviewer: the first maintainer, unless they authored the PR", () => {
  assert.deepEqual(intendedReviewer(["Frees0u1", "x"], "apm-bot[bot]"), { reviewer: "Frees0u1", eligible: true, reason: null });
  const own = intendedReviewer(["Frees0u1"], "frees0u1");
  assert.equal(own.eligible, false);
  assert.match(own.reason, /author/);
  assert.equal(intendedReviewer([], "x").eligible, false);
  assert.equal(intendedReviewer(undefined, "x").reviewer, null);
});

test("hasRequestedReviewer matches logins case-insensitively and skips team requests", () => {
  assert.equal(hasRequestedReviewer([{ login: "Frees0u1" }], "frees0u1"), true);
  assert.equal(hasRequestedReviewer([{ name: "team", slug: "team" }, { login: "x" }], "Frees0u1"), false);
  assert.equal(hasRequestedReviewer(null, "Frees0u1"), false);
  assert.equal(hasRequestedReviewer([{ login: "x" }], null), false);
});

test("ensureReviewer leaves a present request alone", () => {
  const gh = fakeGh();
  assert.equal(ensureReviewer(config, gh, 5, open({ reviewRequests: [{ login: "Frees0u1" }] })).status, "present");
  assert.equal(posts(gh).length, 0);
});

test("ensureReviewer restores a missing request through the REST endpoint and checks GitHub recorded it", () => {
  const gh = fakeGh({ post: { requested_reviewers: [{ login: "Frees0u1" }] } });
  assert.deepEqual(ensureReviewer(config, gh, 5, open()), { status: "requested", reviewer: "Frees0u1", reason: null });
  assert.deepEqual(posts(gh)[0], ["api", "-X", "POST", "repos/{owner}/{repo}/pulls/5/requested_reviewers", "-f", "reviewers[]=Frees0u1"]);
});

test("ensureReviewer reports a request GitHub did not record", () => {
  const gh = fakeGh({ post: { requested_reviewers: [] } });
  const r = ensureReviewer(config, gh, 5, open({ isDraft: true }));
  assert.equal(r.status, "unrecorded");
  assert.match(r.reason, /draft/);
});

test("ensureReviewer never requests the PR author, skips closed PRs and returns a refusal instead of throwing", () => {
  const own = fakeGh();
  assert.equal(ensureReviewer(config, own, 5, open({ author: { login: "Frees0u1" } })).status, "ineligible");
  assert.equal(posts(own).length, 0);
  assert.equal(ensureReviewer(config, fakeGh(), 5, open({ state: "MERGED" })).status, "skipped");
  const refused = fakeGh({ post: Object.assign(new Error("x"), { stderr: "Reviews may only be requested from collaborators\nmore" }) });
  assert.deepEqual(ensureReviewer(config, refused, 5, open()), { status: "failed", reviewer: "Frees0u1", reason: "Reviews may only be requested from collaborators" });
});

test("settlePr moves an open PR to its waiting state and restores the review request", () => {
  const log = [];
  const gh = fakeGh({ view: open(), post: { requested_reviewers: [{ login: "Frees0u1" }] } });
  settlePr(config, gh, 7, (m) => log.push(m));
  assert.deepEqual(gh.states, [[7, "PendingReview"]]);
  assert.equal(posts(gh).length, 1);
  assert.deepEqual(log, ["restored review request for Frees0u1 on PR #7"]);

  const draft = fakeGh({ view: open({ isDraft: true, reviewRequests: [{ login: "Frees0u1" }] }) });
  settlePr(config, draft, 8);
  assert.deepEqual(draft.states, [[8, "PendingDesign"]]);
  assert.equal(posts(draft).length, 0);
});

test("settlePr with request: false (a revise still owed) moves the label but asks nobody to look", () => {
  const gh = fakeGh({ view: open(), post: { requested_reviewers: [{ login: "Frees0u1" }] } });
  settlePr(config, gh, 7, () => {}, { request: false });
  assert.deepEqual(gh.states, [[7, "PendingReview"]]);
  assert.equal(posts(gh).length, 0);
});

test("settlePr leaves a closed PR alone and logs a failed read", () => {
  const closed = fakeGh({ view: { state: "CLOSED", author: { login: "bot" } } });
  settlePr(config, closed, 7);
  assert.deepEqual(closed.states, []);
  const log = [];
  settlePr(config, fakeGh({ view: Object.assign(new Error("x"), { stderr: "HTTP 502" }) }), 7, (m) => log.push(m));
  assert.deepEqual(log, ["could not read PR #7: HTTP 502"]);
});
