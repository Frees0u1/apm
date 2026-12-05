import assert from "node:assert/strict";
import test from "node:test";
import { settlePr } from "../workflow/lib/dispatch.mjs";
import { ensureReviewer, hasRequestedReviewer, intendedReviewer } from "../workflow/lib/ops.mjs";

// A fake gh: `view` answers `gh pr view`, `post` answers the requested_reviewers POST (or throws), and every call is recorded.
function fakeGh({ view, post, after, labels = [] } = {}) {
  const calls = [];
  const states = [];
  const gh = {
    calls,
    states,
    gh: (...args) => {
      calls.push(args);
      if (args[0] === "api" && args.includes("POST")) {
        if (post instanceof Error) throw post;
        return post ?? "";
      }
      return "";
    },
    json: (...args) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        if (view instanceof Error) throw view;
        return args.includes("reviewRequests") && args.at(-1) === "reviewRequests" ? after ?? view : view;
      }
      return { labels: labels.map((name) => ({ name })) };
    },
    setState: (n, _s, to) => states.push([n, to]),
  };
  return gh;
}

const config = { maintainers: ["Frees0u1", "other"] };
const posts = (gh) => gh.calls.filter((c) => c[0] === "api" && c.includes("POST"));

test("intendedReviewer: the first maintainer, unless they authored the PR", () => {
  assert.deepEqual(intendedReviewer(["Frees0u1", "x"], "apm-bot[bot]"), { reviewer: "Frees0u1", eligible: true, reason: null });
  const own = intendedReviewer(["Frees0u1"], "frees0u1");
  assert.equal(own.eligible, false);
  assert.match(own.reason, /author/);
  assert.equal(intendedReviewer([], "x").eligible, false);
  assert.equal(intendedReviewer(undefined, "x").reviewer, null);
});

test("hasRequestedReviewer reads gh's reviewRequests and REST requested_reviewers, case-insensitively", () => {
  assert.equal(hasRequestedReviewer([{ login: "Frees0u1" }], "frees0u1"), true);
  assert.equal(hasRequestedReviewer([{ name: "team" }, { login: "x" }], "Frees0u1"), false);
  assert.equal(hasRequestedReviewer(["Frees0u1"], "Frees0u1"), true);
  assert.equal(hasRequestedReviewer(null, "Frees0u1"), false);
});

test("ensureReviewer leaves a present request alone", () => {
  const gh = fakeGh({ view: { state: "OPEN", isDraft: false, author: { login: "bot" }, reviewRequests: [{ login: "Frees0u1" }] } });
  assert.equal(ensureReviewer(config, gh, 5).status, "present");
  assert.equal(posts(gh).length, 0);
});

test("ensureReviewer restores a missing request through the REST endpoint and checks GitHub recorded it", () => {
  const gh = fakeGh({
    view: { state: "OPEN", isDraft: false, author: { login: "bot" }, reviewRequests: [] },
    post: JSON.stringify({ requested_reviewers: [{ login: "Frees0u1" }] }),
  });
  const r = ensureReviewer(config, gh, 5);
  assert.deepEqual(r, { status: "requested", reviewer: "Frees0u1", reason: null });
  assert.deepEqual(posts(gh)[0], ["api", "-X", "POST", "repos/{owner}/{repo}/pulls/5/requested_reviewers", "-f", "reviewers[]=Frees0u1"]);
});

test("ensureReviewer reports a request GitHub did not record, with a draft hint", () => {
  const gh = fakeGh({
    view: { state: "OPEN", isDraft: true, author: { login: "bot" }, reviewRequests: [] },
    post: JSON.stringify({ requested_reviewers: [] }),
  });
  const r = ensureReviewer(config, gh, 5);
  assert.equal(r.status, "unrecorded");
  assert.match(r.reason, /draft/);
});

test("ensureReviewer never requests the PR author, skips closed PRs and returns a refusal instead of throwing", () => {
  const own = fakeGh({ view: { state: "OPEN", isDraft: false, author: { login: "Frees0u1" }, reviewRequests: [] } });
  assert.equal(ensureReviewer(config, own, 5).status, "ineligible");
  assert.equal(posts(own).length, 0);
  const closed = fakeGh({ view: { state: "MERGED", author: { login: "bot" }, reviewRequests: [] } });
  assert.equal(ensureReviewer(config, closed, 5).status, "skipped");
  const refused = fakeGh({
    view: { state: "OPEN", isDraft: false, author: { login: "bot" }, reviewRequests: [] },
    post: Object.assign(new Error("x"), { stderr: "Reviews may only be requested from collaborators\nmore" }),
  });
  assert.deepEqual(ensureReviewer(config, refused, 5), { status: "failed", reviewer: "Frees0u1", reason: "Reviews may only be requested from collaborators" });
});

test("settlePr moves an open PR to its waiting state and restores the review request", () => {
  const log = [];
  const gh = fakeGh({
    view: { state: "OPEN", isDraft: false, author: { login: "bot" }, reviewRequests: [] },
    post: JSON.stringify({ requested_reviewers: [{ login: "Frees0u1" }] }),
  });
  settlePr(config, gh, 7, (m) => log.push(m));
  assert.deepEqual(gh.states, [[7, "PendingReview"]]);
  assert.equal(posts(gh).length, 1);
  assert.match(log.join("\n"), /restored review request for Frees0u1 on PR #7/);

  const draft = fakeGh({ view: { state: "OPEN", isDraft: true, author: { login: "bot" }, reviewRequests: [{ login: "Frees0u1" }] } });
  settlePr(config, draft, 8);
  assert.deepEqual(draft.states, [[8, "PendingDesign"]]);
  assert.equal(posts(draft).length, 0);
});

test("settlePr leaves a closed PR alone and logs a failed read", () => {
  const closed = fakeGh({ view: { state: "CLOSED", author: { login: "bot" } } });
  settlePr(config, closed, 7);
  assert.deepEqual(closed.states, []);
  const log = [];
  settlePr(config, fakeGh({ view: Object.assign(new Error("x"), { stderr: "HTTP 502" }) }), 7, (m) => log.push(m));
  assert.deepEqual(log, ["could not read PR #7: HTTP 502"]);
});
