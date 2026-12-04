import assert from "node:assert/strict";
import test from "node:test";
import { ciExit, ciVerdict, fetchCi, formatCi, waitCi } from "../workflow/lib/ci.mjs";

const run = (id, name, status, conclusion = null) => ({ id, name, status, conclusion, details_url: `https://github.com/acme/widgets/actions/runs/${id}/job/1` });

test("ci: verdict from check runs and commit statuses", () => {
  assert.equal(ciVerdict([], []).state, "none");
  assert.equal(ciVerdict([run(1, "check", "completed", "success"), run(2, "lint", "completed", "skipped")]).state, "pass");
  assert.equal(ciVerdict([run(1, "check", "completed", "neutral")]).state, "pass");
  assert.equal(ciVerdict([run(1, "check", "in_progress")]).state, "pending");
  assert.equal(ciVerdict([run(1, "check", "queued"), run(2, "lint", "completed", "failure")]).state, "fail", "a failure is final while others run");
  for (const c of ["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]) assert.equal(ciVerdict([run(1, "check", "completed", c)]).state, "fail", c);
  assert.equal(ciVerdict([], [{ context: "ci/legacy", state: "pending" }]).state, "pending");
  assert.equal(ciVerdict([], [{ context: "ci/legacy", state: "error" }]).state, "fail");
  assert.equal(ciVerdict([run(1, "check", "completed", "success")], [{ context: "ci/legacy", state: "success" }]).state, "pass");
});

test("ci: a rerun replaces the failed run of the same name", () => {
  assert.equal(ciVerdict([run(1, "check", "completed", "failure"), run(2, "check", "completed", "success")]).state, "pass");
  assert.equal(ciVerdict([run(2, "check", "in_progress"), run(1, "check", "completed", "failure")]).state, "pending");
});

test("ci: fetches the PR's current head and its checks", () => {
  const calls = [];
  const gh = {
    json: (...args) => {
      calls.push(args[1]);
      if (args[1].endsWith("/pulls/9")) return { head: { sha: "abc1234def" } };
      if (args[1].includes("/check-runs")) return [{ check_runs: [run(1, "check", "completed", "success")] }, { check_runs: [run(2, "lint", "completed", "success")] }];
      return [{ statuses: [{ context: "ci/legacy", state: "success" }] }, { statuses: [] }];
    },
  };
  const v = fetchCi(gh, 9);
  assert.equal(v.sha, "abc1234def");
  assert.equal(v.state, "pass");
  assert.equal(v.checks.length, 3, "every page of check runs and statuses is read");
  assert.deepEqual(calls, ["repos/{owner}/{repo}/pulls/9", "repos/{owner}/{repo}/commits/abc1234def/check-runs?per_page=100", "repos/{owner}/{repo}/commits/abc1234def/status?per_page=100"]);
});

// A fake clock: sleep advances it, so no test waits for real.
const clock = () => {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms) };
};
const seq = (...states) => {
  let i = 0;
  return () => ({ sha: "abc1234", checks: [], ...states[Math.min(i++, states.length - 1)] });
};

test("ci: waits through pending until a result", async () => {
  const c = clock();
  const v = await waitCi(seq({ state: "none" }, { state: "pending" }, { state: "pending" }, { state: "pass" }), { ...c, intervalMs: 10_000 });
  assert.equal(v.state, "pass");
  assert.equal(c.now(), 30_000);
});

test("ci: no checks pass only after the grace period, so a fresh push is not mistaken for no CI", async () => {
  const c = clock();
  const v = await waitCi(seq({ state: "none" }), { ...c, graceMs: 60_000, intervalMs: 20_000 });
  assert.equal(v.state, "none");
  assert.equal(c.now(), 60_000);
});

test("ci: still running at the timeout is reported as timeout", async () => {
  const c = clock();
  const v = await waitCi(seq({ state: "pending" }), { ...c, timeoutMs: 100_000, intervalMs: 30_000 });
  assert.equal(v.state, "timeout");
  assert.ok(c.now() >= 100_000);
});

test("ci: exit codes and the summary line", () => {
  assert.deepEqual(["pass", "none", "fail", "timeout"].map(ciExit), [0, 0, 1, 3]);
  const v = { sha: "abc1234def", ...ciVerdict([run(7, "check", "completed", "failure"), run(8, "lint", "completed", "success")]) };
  const out = formatCi(v);
  assert.match(out, /^fail    check {2}https:\/\/github\.com\/acme\/widgets\/actions\/runs\/7\/job\/1$/m);
  assert.match(out, /^ci fail on abc1234: 1 failed, 1 passed, 0 still running\. Read a failed run with `gh run view <run id> --log-failed`/m);
  assert.match(formatCi({ sha: "abc1234", ...ciVerdict([]) }), /ci none on abc1234: no checks reported/);
});

test("ci: a failed poll is retried; three in a row end the wait", async () => {
  const c = clock();
  let n = 0;
  const flaky = () => {
    if (++n <= 2) throw new Error("HTTP 502");
    return { sha: "abc1234", checks: [], state: "pass" };
  };
  assert.equal((await waitCi(flaky, { ...c, intervalMs: 10_000 })).state, "pass");
  await assert.rejects(waitCi(() => { throw new Error("HTTP 502"); }, { ...clock(), intervalMs: 10_000 }), /HTTP 502/);
});

test("ci: waits until the PR's head is the commit just pushed, so the old head's checks never answer for it", () => {
  const gh = (headSha, fork) => ({
    json: (...args) => {
      if (args[1].endsWith("/pulls/9")) return { head: { sha: headSha, ref: "agent/issue-9", repo: { full_name: fork || "o/r" } }, base: { repo: { full_name: "o/r" } } };
      if (args[1].includes("/check-runs")) return [{ check_runs: [run(1, "check", "completed", "success")] }];
      return [{ statuses: [] }];
    },
  });
  const stale = fetchCi(gh("old1234aaaa"), 9, { sha: "new5678bbbb", branch: "agent/issue-9" });
  assert.equal(stale.state, "pending");
  assert.equal(stale.expected, "new5678bbbb");
  assert.match(formatCi({ ...stale, state: "timeout" }), /head is still old1234, not new5678 .*Push it/);
  assert.equal(fetchCi(gh("new5678bbbb"), 9, { sha: "new5678bbbb", branch: "agent/issue-9" }).state, "pass");
  // Another branch's checkout (the primary, a verifier elsewhere) says nothing about this PR's head.
  assert.equal(fetchCi(gh("old1234aaaa"), 9, { sha: "new5678bbbb", branch: "main" }).state, "pass");
  // A fork's branch of the same name is not this checkout.
  assert.equal(fetchCi(gh("old1234aaaa", "someone/r"), 9, { sha: "new5678bbbb", branch: "agent/issue-9" }).state, "pass");
  // --head has no branch and always applies; an abbreviated sha matches.
  assert.equal(fetchCi(gh("old1234aaaa"), 9, { sha: "new5678" }).state, "pending");
  assert.equal(fetchCi(gh("new5678bbbb"), 9, { sha: "new5678" }).state, "pass");
});

test("ci: a head still out of sync after the grace period ends the wait early", async () => {
  const c = clock();
  const v = await waitCi(() => ({ sha: "old1234", expected: "new5678", state: "pending", checks: [] }), { ...c, graceMs: 60_000, intervalMs: 20_000, timeoutMs: 30 * 60_000 });
  assert.equal(v.state, "timeout");
  assert.ok(c.now() < 2 * 60_000, "did not wait for the full timeout");
});
