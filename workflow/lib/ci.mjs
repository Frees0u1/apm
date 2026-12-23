// `apm-flow ci <pr>`: wait for the checks on the PR's current head commit and say pass, fail, none or timeout.
// Maintainers run it by hand; in-flow agents read `gh pr checks` instead and never run it.
// Read only: it never reruns or changes anything.
import { shortSha } from "../../shared/helpers.mjs";

// Check-run conclusions that block. neutral and skipped do not.
const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "startup_failure", "stale"]);

// checkRuns: GitHub check runs ({id, name, status, conclusion, details_url}); statuses: commit statuses
// ({context, state, target_url}) from the combined status, which already holds only the latest per context.
// Returns {state: "pass"|"fail"|"pending"|"none", checks: [{name, bucket, url}]}.
export function ciVerdict(checkRuns = [], statuses = []) {
  // A rerun adds a run with the same name; only the newest counts.
  const latest = new Map();
  for (const r of checkRuns) if (!latest.has(r.name) || r.id > latest.get(r.name).id) latest.set(r.name, r);
  const checks = [
    ...[...latest.values()].map((r) => ({
      name: r.name,
      bucket: r.status !== "completed" ? "pending" : FAILED.has(r.conclusion) ? "fail" : r.conclusion === "skipped" ? "skip" : "pass",
      url: r.details_url || "",
    })),
    ...statuses.map((s) => ({ name: s.context, bucket: s.state === "success" ? "pass" : s.state === "pending" ? "pending" : "fail", url: s.target_url || "" })),
  ];
  const has = (b) => checks.some((c) => c.bucket === b);
  // A failure is final even while other checks run: the implementer can start fixing.
  const state = !checks.length ? "none" : has("fail") ? "fail" : has("pending") ? "pending" : "pass";
  return { state, checks };
}

// The head commit and its checks, fetched fresh on every poll so a push during the wait is followed.
// expect ({sha, branch?}): the commit the caller just pushed. GitHub shows a push on the PR a few seconds late, and
// until then the old head's checks would answer for the new commit, so the PR waits ("pending", stale) until its
// head is expect.sha. With a branch, only when the PR's head branch is that branch of this repository (the caller's
// own checkout; a fork's branch of the same name is not).
export function fetchCi(gh, pr, expect = null) {
  const { head, base } = gh.json("api", `repos/{owner}/{repo}/pulls/${pr}`);
  const sha = head.sha;
  const ours = !expect?.branch || (expect.branch === head.ref && head.repo?.full_name === base?.repo?.full_name);
  if (expect?.sha && ours && !sha.startsWith(expect.sha)) return { sha, expected: expect.sha, state: "pending", checks: [] };
  const pages = gh.json("api", `repos/{owner}/{repo}/commits/${sha}/check-runs?per_page=100`, "--paginate", "--slurp") || [];
  const runs = pages.flatMap((p) => p.check_runs || []);
  const statusPages = gh.json("api", `repos/{owner}/{repo}/commits/${sha}/status?per_page=100`, "--paginate", "--slurp") || [];
  const statuses = statusPages.flatMap((p) => p.statuses || []);
  return { sha, ...ciVerdict(runs, statuses) };
}

// Polls until pass or fail, or until timeoutMs. Checks register a few seconds after a push, so "none" is only
// believed after graceMs; a repository without CI then passes the gate (a timeout shorter than graceMs cannot see
// that and ends in timeout). A failed poll (a network or API hiccup) is retried; three in a row end the wait.
export async function waitCi(fetch, { timeoutMs = 30 * 60_000, graceMs = 3 * 60_000, intervalMs = 20_000, maxErrors = 3, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const start = now();
  for (let errors = 0; ; ) {
    let v;
    try {
      v = fetch();
      errors = 0;
    } catch (e) {
      if (++errors >= maxErrors || now() - start >= timeoutMs) throw e;
      await sleep(intervalMs);
      continue;
    }
    const waited = now() - start;
    if (v.state === "pass" || v.state === "fail") return v;
    if (v.state === "none" && waited >= graceMs) return v;
    // A head that is still not the expected commit after the grace period is out of sync (not pushed, or the PR moved
    // on): say so now instead of waiting out the timeout.
    if (v.expected && waited >= graceMs) return { ...v, state: "timeout" };
    if (waited >= timeoutMs) return { ...v, state: "timeout" };
    await sleep(intervalMs);
  }
}

// Exit codes: 0 pass or no CI, 1 a check failed, 3 still running at the timeout.
export const ciExit = (state) => ({ pass: 0, none: 0, fail: 1 })[state] ?? 3;

export function formatCi(v) {
  const n = (b) => v.checks.filter((c) => c.bucket === b).length;
  const lines = v.checks.filter((c) => c.bucket === "fail" || c.bucket === "pending").map((c) => `${c.bucket.padEnd(7)} ${c.name}${c.url ? `  ${c.url}` : ""}`);
  const head = `ci ${v.state} on ${shortSha(v.sha)}`;
  if (v.expected) return `${head}: the PR's head is still ${shortSha(v.sha)}, not ${shortSha(v.expected)} (your HEAD, or --head). Push it, or pull if the PR moved on, then run apm-flow ci again.`;
  const tail = {
    pass: `${n("pass")} passed${n("skip") ? `, ${n("skip")} skipped` : ""}`,
    none: "no checks reported; nothing to wait for",
    fail: `${n("fail")} failed, ${n("pass")} passed, ${n("pending")} still running. Read a failed run with \`gh run view <run id> --log-failed\` (the id is in the URL).`,
    timeout: `${n("pending")} still running at the timeout; run apm-flow ci again`,
  }[v.state];
  return [...lines, `${head}: ${tail}`].join("\n");
}
