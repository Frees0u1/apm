import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { overlay, parseConfig, validateConfig } from "../workflow/lib/config.mjs";
import { dispatch } from "../workflow/lib/dispatch.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

// The dispatcher keeps each PR's verdict label true to its head (issue #64): a sweep before the loop, and a sync after
// every run on a PR, including a run that falls back to another provider.
const baseYaml = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8").replace("[octocat]", "[alice]");
const realGit = ["/usr/bin/git", "/opt/homebrew/bin/git"].find((p) => fs.existsSync(p)) || "git";
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);

function makeConfig(root, providers = ["claude"]) {
  const { config, errors } = validateConfig(overlay(parseConfig(baseYaml).config, { dispatch: { provider: providers[0], providers, roles: {} }, quota: { enabled: false } }));
  assert.deepEqual(errors, []);
  return { ...config, root };
}

async function withTempRepo(fn) {
  const saved = process.env.XDG_STATE_HOME;
  const stateHome = fs.mkdtempSync(path.join(os.tmpdir(), "apm-dv-state-"));
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-dv-repo-")));
  process.env.XDG_STATE_HOME = stateHome;
  try {
    execFileSync(realGit, ["init", "-q"], { cwd: root });
    return await fn(root);
  } finally {
    if (saved === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = saved;
    fs.rmSync(stateHome, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const implementerReport = (pr) => `\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "implementer", issue: 73, pr, status: "awaiting-approval", next: "verify", needs: null, summary: "implemented" })}\n\`\`\`\n`;

// One open PR #101 whose Verdict:Fail was given for an older head than its current one.
function fakeGh({ issueLabels }) {
  const issue = { number: 73, title: "T", labels: [{ name: "PendingPick" }, { name: "Size:S" }], body: "" };
  const verdict = { labels: ["Working", "Verdict:Fail"] };
  const writes = [];
  let state = "PendingPick";
  const staleReport = { at: "2026-12-05T10:00:00Z", login: "alice", bot: false, body: `<!-- apm:report -->\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "verifier", issue: null, pr: 101, status: "fail", next: "maintainer", needs: null, summary: "no", head: OLD })}\n\`\`\`` };
  return {
    verdict,
    writes,
    gh: {
      openIssues: () => (issueLabels && state === "PendingPick" ? [{ ...issue, labels: [{ name: state }, { name: "Size:S" }] }] : []),
      openPrs: () => [],
      issueItems: (n) => (n === 101 ? [staleReport] : []),
      list: () => [],
      json: (cmd, arg, ...rest) => {
        if (cmd === "pr" && arg === "list") return verdict.labels.includes("Verdict:Fail") && rest.includes("Verdict:Fail") ? [{ number: 101 }] : [];
        if (cmd === "pr" && arg === "view") return { state: "OPEN", isDraft: false, headRefOid: NEW, labels: verdict.labels.map((name) => ({ name })), author: { login: "bot" }, reviewRequests: [{ login: "alice" }] };
        return issue;
      },
      gh: (...a) => {
        writes.push(a.join(" "));
        if (a[2] === "DELETE") verdict.labels = verdict.labels.filter((l) => l !== decodeURIComponent(a[3].split("/labels/")[1]));
        return "";
      },
      setState: (_n, _s, to) => { state = to; },
      comment: () => {},
    },
  };
}

const deps = (gh, root, runAgent, logs = []) => ({
  now: () => Date.parse("2026-12-05T14:00:00Z"),
  log: (l) => logs.push(l),
  notify: () => {},
  claimDispatcher: () => ({ ok: true }),
  gh,
  ensureWorktree: () => root,
  agentArgs: (_c, _r, provider) => [provider.target],
  runAgent,
});

test("dispatch: a verdict left for an older head is cleared before anything runs, even with nothing to do", async () => {
  await withTempRepo(async (root) => {
    const f = fakeGh({ issueLabels: false });
    const logs = [];
    await dispatch(makeConfig(root), { deps: deps(f.gh, root, async () => assert.fail("no run expected"), logs) });
    assert.deepEqual(f.verdict.labels, ["Working"]);
    assert.ok(f.writes.some((w) => /DELETE .*issues\/101\/labels\/Verdict%3AFail/.test(w)));
    assert.ok(logs.some((l) => /nothing to do/.test(l)));
  });
});

test("dispatch: after a run that reports a PR, its verdict label is re-synced to the PR's head", async () => {
  await withTempRepo(async (root) => {
    const f = fakeGh({ issueLabels: true });
    f.verdict.labels = ["Working"]; // the sweep has nothing to clear; only the post-run sync can
    f.writes.length = 0;
    let verdictAfterRun = null;
    const bumped = { ...f.gh, json: (...a) => (a[0] === "pr" && a[1] === "list" ? [] : f.gh.json(...a)) };
    await dispatch(makeConfig(root), {
      deps: deps(bumped, root, async () => {
        f.verdict.labels = ["Working", "Verdict:Fail"]; // the agent's push left a verdict for the older head
        return { code: 0, output: implementerReport(101) };
      }),
    });
    verdictAfterRun = f.verdict.labels;
    assert.deepEqual(verdictAfterRun, ["Working"]);
    assert.ok(f.writes.some((w) => /DELETE .*issues\/101\/labels\/Verdict%3AFail/.test(w)));
  });
});

test("dispatch: a run that hit a limit and fell back to another provider still ends with the PR's verdict synced", async () => {
  await withTempRepo(async (root) => {
    const f = fakeGh({ issueLabels: true });
    f.verdict.labels = ["Working"];
    f.writes.length = 0;
    const bumped = { ...f.gh, json: (...a) => (a[0] === "pr" && a[1] === "list" ? [] : f.gh.json(...a)) };
    const attempts = [];
    await dispatch(makeConfig(root, ["agy:gemini", "claude"]), {
      deps: deps(bumped, root, async (provider) => {
        attempts.push(provider.target);
        if (provider.target === "agy:gemini") return { code: 1, output: "Error: usage limit reached" };
        f.verdict.labels = ["Working", "Verdict:Fail"];
        return { code: 0, output: implementerReport(101) };
      }),
    });
    assert.deepEqual(attempts, ["agy:gemini", "claude"]);
    assert.deepEqual(f.verdict.labels, ["Working"]);
  });
});

test("dispatch: the verdict sync follows the job's PR, not a PR number the agent's report names", async () => {
  await withTempRepo(async (root) => {
    const writes = [];
    const issue = { number: 73, title: "T", labels: [{ name: "PendingReview" }, { name: "Size:S" }], body: "" };
    const pr = { number: 10, title: "PR", isDraft: false, author: { login: "bot" }, headRefOid: NEW, headRefName: "agent/issue-73", labels: [] };
    let revised = false;
    const gh = {
      openIssues: () => (revised ? [] : [issue]),
      openPrs: () => [pr],
      prItems: () => [{ at: "2026-12-05T13:00:00Z", body: "please change it", login: "alice", bot: false }],
      issueItems: () => [],
      list: () => [],
      json: (cmd, arg) => {
        if (cmd === "pr" && arg === "list") return [];
        // Both PRs carry a verdict no report backs: a sync of either one removes it.
        if (cmd === "pr" && arg === "view") return { state: "OPEN", isDraft: false, headRefOid: NEW, labels: [{ name: "Verdict:Pass" }], author: { login: "bot" }, reviewRequests: [{ login: "alice" }] };
        return issue;
      },
      gh: (...a) => { writes.push(a.join(" ")); return ""; },
      setState: () => {},
      comment: () => {},
    };
    const wrongPr = `\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "implementer", issue: 73, pr: 11, status: "awaiting-approval", next: "verify", needs: null, summary: "revised" })}\n\`\`\`\n`;
    const logs = [];
    await dispatch(makeConfig(root), { deps: deps(gh, root, async () => { revised = true; return { code: 0, output: wrongPr }; }, logs) });
    assert.ok(logs.some((l) => /start revise/.test(l)), logs.join("\n"));
    assert.ok(writes.some((w) => /DELETE .*issues\/10\/labels\/Verdict%3APass/.test(w)), writes.join("\n"));
    assert.ok(!writes.some((w) => /issues\/11\/labels/.test(w)), writes.join("\n"));
  });
});
