import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { prLabel } from "../workflow/lib/ops.mjs";
import { reportComment } from "../workflow/lib/report.mjs";
import { describeVerdict, sweepVerdicts, syncVerdict, verdictEdits, verdictFor, VERDICT_LABELS } from "../workflow/lib/verdict.mjs";

const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const config = {
  maintainers: ["alice"],
  identity: "app",
  appSlug: "apm-bot",
  labels: [
    { name: "Working", group: "state" },
    { name: "PendingReview", group: "state" },
    { name: "Verdict:Pass", group: "verdict" },
    { name: "Verdict:Fail", group: "verdict" },
  ],
};
const report = (status, head, extra = {}) =>
  reportComment(`Verdict.\n\n\`\`\`apm-report\n${JSON.stringify({ v: 1, role: "verifier", issue: 3, pr: 4, status, next: { pass: "maintainer", fail: "implementer", "needs-user": "maintainer", failed: "retry" }[status], needs: status === "needs-user" ? "which?" : null, summary: "s", ...(head ? { head } : {}), ...extra })}\n\`\`\``);
const bot = (body, at) => ({ body, at, login: "apm-bot[bot]", bot: true });

test("verdict: the newest trusted verifier report for exactly the current head decides", () => {
  assert.equal(verdictFor([bot(report("pass", NEW), "2026-12-05T10:00:00Z")], NEW, config), "pass");
  assert.equal(verdictFor([bot(report("fail", NEW), "2026-12-05T10:00:00Z")], NEW, config), "fail");
  // A later report for the same head replaces an earlier one, whatever order the items come in.
  const items = [bot(report("pass", NEW), "2026-12-05T11:00:00Z"), bot(report("fail", NEW), "2026-12-05T10:00:00Z")];
  assert.equal(verdictFor(items, NEW, config), "pass");
  assert.equal(verdictFor(items.reverse(), NEW, config), "pass");
  // A report for an older head never counts, even when it arrives after the current head's verdict.
  const late = [bot(report("pass", NEW), "2026-12-05T10:00:00Z"), bot(report("fail", OLD), "2026-12-05T12:00:00Z")];
  assert.equal(verdictFor(late, NEW, config), "pass");
  // After a push the old verdict is stale: no label until the new head is verified.
  assert.equal(verdictFor([bot(report("pass", OLD), "2026-12-05T10:00:00Z")], NEW, config), null);
  // needs-user on the head clears it; failed (could not finish) is no verdict and leaves the earlier one.
  assert.equal(verdictFor([bot(report("pass", NEW), "2026-12-05T10:00:00Z"), bot(report("needs-user", NEW), "2026-12-05T11:00:00Z")], NEW, config), null);
  assert.equal(verdictFor([bot(report("pass", NEW), "2026-12-05T10:00:00Z"), bot(report("failed", NEW), "2026-12-05T11:00:00Z")], NEW, config), "pass");
  // A needs-user without a head cannot be pinned, so it clears (it never sets one); a later verdict on the head wins.
  assert.equal(verdictFor([bot(report("fail", NEW), "2026-12-05T10:00:00Z"), bot(report("needs-user", null), "2026-12-05T11:00:00Z")], NEW, config), null);
  assert.equal(verdictFor([bot(report("needs-user", null), "2026-12-05T10:00:00Z"), bot(report("fail", NEW), "2026-12-05T11:00:00Z")], NEW, config), "fail");
  // A maintainer may post it too (identity human); a stranger, another bot, a report without a head or the marker may not.
  assert.equal(verdictFor([{ body: report("fail", NEW), at: "2026-12-05T10:00:00Z", login: "Alice", bot: false }], NEW, config), "fail");
  assert.equal(verdictFor([{ body: report("fail", NEW), at: "2026-12-05T10:00:00Z", login: "mallory", bot: false }], NEW, config), null);
  assert.equal(verdictFor([{ body: report("fail", NEW), at: "2026-12-05T10:00:00Z", login: "other[bot]", bot: true }], NEW, config), null);
  assert.equal(verdictFor([bot(report("pass", null), "2026-12-05T10:00:00Z")], NEW, config), null);
  assert.equal(verdictFor([bot(report("pass", NEW).replace("<!-- apm:report -->\n", "Quoted:\n"), "2026-12-05T10:00:00Z")], NEW, config), null);
  // Another role's report is not a verdict.
  const impl = reportComment('```apm-report\n{"v":1,"role":"implementer","issue":3,"pr":4,"status":"awaiting-approval","next":"verify","needs":null,"summary":"s"}\n```');
  assert.equal(verdictFor([bot(report("fail", NEW), "2026-12-05T10:00:00Z"), bot(impl, "2026-12-05T11:00:00Z")], NEW, config), "fail");
  assert.equal(verdictFor([], NEW, config), null);
  assert.equal(verdictFor([bot(report("pass", NEW), "2026-12-05T10:00:00Z")], "", config), null);
});

test("verdict: label edits keep exactly the wanted label, and only one the repository lists", () => {
  const both = Object.values(VERDICT_LABELS);
  assert.deepEqual(verdictEdits(["Working"], "pass", both), { want: "Verdict:Pass", add: "Verdict:Pass", remove: [] });
  assert.deepEqual(verdictEdits(["Verdict:Pass", "bug"], "fail", both), { want: "Verdict:Fail", add: "Verdict:Fail", remove: ["Verdict:Pass"] });
  assert.deepEqual(verdictEdits(["Verdict:Pass", "Verdict:Fail"], "pass", both), { want: "Verdict:Pass", add: null, remove: ["Verdict:Fail"] });
  assert.deepEqual(verdictEdits(["Verdict:Fail"], null, both), { want: null, add: null, remove: ["Verdict:Fail"] });
  assert.deepEqual(verdictEdits([], null, both), { want: null, add: null, remove: [] });
  // A repository that lists only Verdict:Fail never gets Verdict:Pass.
  assert.deepEqual(verdictEdits(["Verdict:Fail"], "pass", ["Verdict:Fail"]), { want: null, add: null, remove: ["Verdict:Fail"] });
});

// An in-memory gh: one PR, its labels, its comments; records every write.
const fakeGh = ({ state = "OPEN", head = NEW, labels = [], items = [], isDraft = false, timeline = [] } = {}) => {
  const pr = { state, isDraft, headRefOid: head, labels: [...labels] };
  const writes = [];
  return {
    pr,
    writes,
    json: (...args) => {
      if (args[0] === "pr" && args[1] === "view") return { ...pr, labels: pr.labels.map((name) => ({ name })) };
      if (args[0] === "api") return { labels: pr.labels.map((name) => ({ name })) };
      throw new Error(`unexpected json ${args.join(" ")}`);
    },
    issueItems: () => items,
    list: () => timeline,
    gh: (...args) => {
      writes.push(args.join(" "));
      const [, , method, url, , field] = args;
      const name = decodeURIComponent(url.split("/labels")[1]?.slice(1) || field?.replace("labels[]=", "") || "");
      if (method === "POST" && !pr.labels.includes(name)) pr.labels.push(name);
      if (method === "DELETE") pr.labels = pr.labels.filter((l) => l !== name);
      return "";
    },
    setState: (n, states, to) => {
      pr.labels = [...pr.labels.filter((l) => !states.includes(l)), ...(to ? [to] : [])];
    },
  };
};

test("verdict sync: sets the label from the current head, clears a stale one, and leaves closed PRs and unlisted repositories alone", () => {
  const passed = fakeGh({ labels: ["PendingReview", "Verdict:Fail"], items: [bot(report("pass", NEW), "2026-12-05T10:00:00Z")] });
  assert.deepEqual(syncVerdict(passed, config, 4), { verdict: "pass", label: "Verdict:Pass", head: NEW });
  assert.deepEqual(passed.pr.labels, ["PendingReview", "Verdict:Pass"]);
  assert.equal(describeVerdict(4, { verdict: "pass", label: "Verdict:Pass" }), "PR #4: Verdict:Pass");
  // Already right: nothing is written.
  const again = fakeGh({ labels: ["Verdict:Pass"], items: [bot(report("pass", NEW), "2026-12-05T10:00:00Z")] });
  syncVerdict(again, config, 4);
  assert.deepEqual(again.writes, []);
  // The head moved after the verdict: the label goes until the new head is verified.
  const stale = fakeGh({ labels: ["Working", "Verdict:Fail"], items: [bot(report("fail", OLD), "2026-12-05T10:00:00Z")] });
  assert.deepEqual(syncVerdict(stale, config, 4), { verdict: null, label: null, head: NEW });
  assert.deepEqual(stale.pr.labels, ["Working"]);
  // Closed PRs keep their history; a repository without verdict labels is never touched.
  const closed = fakeGh({ state: "MERGED", labels: ["Verdict:Fail"] });
  assert.equal(syncVerdict(closed, config, 4), null);
  assert.deepEqual(closed.writes, []);
  const unlisted = fakeGh({ labels: ["Verdict:Fail"], items: [bot(report("pass", NEW), "2026-12-05T10:00:00Z")] });
  assert.equal(syncVerdict(unlisted, { ...config, labels: config.labels.filter((l) => l.group !== "verdict") }, 4), null);
  assert.deepEqual(unlisted.writes, []);
  assert.equal(describeVerdict(4, { verdict: "pass", label: null }), "PR #4: no verdict label (verdict pass, label not listed)");
  // A design draft carries no verdict; once accepted (Ready for review, same head) the design's verdict no longer counts.
  const draft = fakeGh({ isDraft: true, labels: ["PendingDesign", "Verdict:Pass"], items: [bot(report("pass", NEW), "2026-12-05T10:00:00Z")] });
  assert.deepEqual(syncVerdict(draft, config, 4), { verdict: null, label: null, head: NEW });
  assert.deepEqual(draft.pr.labels, ["PendingDesign"]);
  const ready = [{ event: "labeled", created_at: "2026-12-05T13:00:00Z" }, { event: "ready_for_review", created_at: "2026-12-05T11:00:00Z" }];
  const accepted = fakeGh({ labels: ["Working"], items: [bot(report("pass", NEW), "2026-12-05T10:00:00Z")], timeline: ready });
  assert.deepEqual(syncVerdict(accepted, config, 4), { verdict: null, label: null, head: NEW });
  assert.deepEqual(accepted.writes, []);
  const reverified = fakeGh({ labels: ["Working"], items: [bot(report("pass", NEW), "2026-12-05T10:00:00Z"), bot(report("fail", NEW), "2026-12-05T12:00:00Z")], timeline: ready });
  assert.equal(syncVerdict(reverified, config, 4).label, "Verdict:Fail");
  // A label another sync already removed (404) is not an error; any other failure is.
  const gone = fakeGh({ labels: ["Verdict:Fail"] });
  const raced = { ...gone, gh: (...a) => { if (a[2] === "DELETE") throw Object.assign(new Error("x"), { stderr: "gh: Label does not exist (HTTP 404)" }); return gone.gh(...a); } };
  assert.deepEqual(syncVerdict(raced, config, 4), { verdict: null, label: null, head: NEW });
  const down = { ...gone, gh: () => { throw Object.assign(new Error("x"), { stderr: "HTTP 502" }); } };
  assert.throws(() => syncVerdict(down, config, 4), /x/);
});

test("verdict sweep: re-syncs every open PR that carries a verdict label; one failure does not stop the others", () => {
  const listed = [];
  const views = { 4: { state: "OPEN", headRefOid: NEW, labels: [{ name: "Verdict:Fail" }] }, 7: { state: "OPEN", headRefOid: NEW, labels: [{ name: "Verdict:Pass" }] } };
  const writes = [];
  const gh = {
    json: (...a) => {
      if (a[1] === "list") {
        listed.push(a[a.indexOf("--label") + 1]);
        return a.includes("Verdict:Pass") ? [{ number: 7 }, { number: 9 }] : [{ number: 4 }, { number: 7 }];
      }
      if (a[1] === "view" && a[2] === "9") throw Object.assign(new Error("x"), { stderr: "HTTP 502\nmore" });
      return views[a[2]];
    },
    // PR 4's fail was for an older head (pushed from the web since); PR 7's pass is for its head.
    list: () => [],
    issueItems: (pr) => (pr === 4 ? [bot(report("fail", OLD), "2026-12-05T10:00:00Z")] : [bot(report("pass", NEW), "2026-12-05T10:00:00Z")]),
    gh: (...a) => writes.push(a.join(" ")),
  };
  assert.deepEqual(sweepVerdicts(gh, config), [
    { pr: 4, result: { verdict: null, label: null, head: NEW } },
    { pr: 7, result: { verdict: "pass", label: "Verdict:Pass", head: NEW } },
    { pr: 9, error: "HTTP 502" },
  ]);
  assert.deepEqual(listed, ["Verdict:Pass", "Verdict:Fail"]);
  assert.deepEqual(writes, ["api -X DELETE repos/{owner}/{repo}/issues/4/labels/Verdict%3AFail"]);
  // A repository without verdict labels lists nothing.
  assert.deepEqual(sweepVerdicts({ json: () => { throw new Error("no"); } }, { ...config, labels: [] }), []);
});

test("pr-label: moving the state also clears a verdict the push made stale; a failed sync is named, not fatal", () => {
  const gh = fakeGh({ labels: ["Working", "Verdict:Fail"], items: [bot(report("fail", OLD), "2026-12-05T10:00:00Z")] });
  assert.equal(prLabel(gh, 4, "PendingReview", config), "PendingReview");
  const broken = { ...fakeGh({ labels: ["Working"] }), issueItems: () => { throw Object.assign(new Error("x"), { stderr: "HTTP 502\nmore" }); } };
  assert.match(prLabel(broken, 4, "PendingReview", config), /^PendingReview \(verdict label not synced: HTTP 502\)$/);
});

test("config: the verdict group takes only the kit's two names, and the templates list both", () => {
  for (const rel of ["templates/apm.example.yml", "../.github/apm.example.yml"]) {
    const text = fs.readFileSync(path.join(KIT_ROOT, rel), "utf8");
    const { config: c, errors } = parseConfig(text);
    assert.deepEqual(errors, [], rel);
    assert.deepEqual(c.labels.filter((l) => l.group === "verdict").map((l) => l.name), ["Verdict:Pass", "Verdict:Fail"], rel);
  }
  const doc = YAML.parse(fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8"));
  doc.labels.push({ name: "Verdict:Maybe", group: "verdict", color: "000000" });
  assert.ok(parseConfig(YAML.stringify(doc)).errors.some((e) => /Verdict:Maybe.*a verdict label is Verdict:Pass or Verdict:Fail/.test(e)));
});

test("cli: report post of a verifier report sets the PR's verdict label for the head it names", async () => {
  const { spawnSync } = await import("node:child_process");
  const os = await import("node:os");
  const { PACKAGE_ROOT } = await import("../workflow/lib/skills.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-verdict-"));
  try {
    const repo = path.join(tmp, "repo");
    const bin = path.join(tmp, "bin");
    fs.mkdirSync(path.join(repo, ".github"), { recursive: true });
    fs.mkdirSync(bin);
    spawnSync("git", ["init", "-q"], { cwd: repo });
    const doc = YAML.parse(fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8"));
    fs.writeFileSync(path.join(repo, ".github", "apm.example.yml"), YAML.stringify({ ...doc, maintainers: ["alice"] }));
    const { useLocalProfile } = await import("./profile-helper.mjs");
    useLocalProfile(repo);
    const posted = report("fail", NEW);
    const comments = JSON.stringify([[{ body: posted, created_at: "2026-12-05T10:00:00Z", user: { login: "alice", type: "User" } }]]);
    const view = JSON.stringify({ state: "OPEN", headRefOid: NEW, labels: [{ name: "PendingReview" }, { name: "Verdict:Pass" }] });
    const log = path.join(tmp, "calls.txt");
    fs.writeFileSync(path.join(tmp, "view.json"), view);
    fs.writeFileSync(path.join(tmp, "comments.json"), comments);
    // Answers the reads report post makes from files (sh's echo would expand the JSON's \n); every call is logged.
    fs.writeFileSync(path.join(bin, "gh"), [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${JSON.stringify(log)}`,
      'case "$*" in',
      `  "pr view 4 --json state,isDraft,headRefOid,labels") cat ${JSON.stringify(path.join(tmp, "view.json"))} ;;`,
      `  *"/issues/4/timeline?per_page=100"*) echo '[[]]' ;;`,
      `  *"/issues/4/comments?per_page=100"*) cat ${JSON.stringify(path.join(tmp, "comments.json"))} ;;`,
      "  *) echo '{}' ;;",
      "esac",
    ].join("\n"), { mode: 0o755 });
    const env = { ...process.env, XDG_STATE_HOME: tmp, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
    const r = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "report", "post", "--pr", "4"], { cwd: repo, encoding: "utf8", env, input: posted.replace("<!-- apm:report -->\n", "") });
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /posted on PR #4\nPR #4: Verdict:Fail/, r.stderr + fs.readFileSync(log, "utf8"));
    const calls = fs.readFileSync(log, "utf8");
    assert.match(calls, /POST repos\/\{owner\}\/\{repo\}\/issues\/4\/comments/);
    assert.match(calls, /POST repos\/\{owner\}\/\{repo\}\/issues\/4\/labels -f labels\[\]=Verdict:Fail/);
    assert.match(calls, /DELETE repos\/\{owner\}\/\{repo\}\/issues\/4\/labels\/Verdict%3APass/);
    // Posted on the issue: the sync reads the PR's comments, so it labels nothing and says so.
    fs.rmSync(log);
    const onIssue = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "report", "post", "--issue", "3"], { cwd: repo, encoding: "utf8", env, input: posted.replace("<!-- apm:report -->\n", "") });
    assert.equal(onIssue.status, 0, onIssue.stderr);
    assert.equal(onIssue.stdout, "posted on issue #3\n");
    assert.match(onIssue.stderr, /only when posted on its PR \(report post --pr <n>\)/);
    assert.doesNotMatch(fs.readFileSync(log, "utf8"), /labels/);
    // A report for an older head labels nothing, and says the current head is not verified.
    fs.rmSync(log);
    const stale = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "report", "post", "--pr", "4"], { cwd: repo, encoding: "utf8", env, input: report("pass", OLD).replace("<!-- apm:report -->\n", "") });
    assert.equal(stale.status, 0, stale.stderr);
    assert.match(stale.stderr, new RegExp(`checked ${OLD.slice(0, 7)}, but PR #4 is now at ${NEW.slice(0, 7)}`));
    // A report without a head is refused before anything is posted.
    fs.rmSync(log);
    const bad = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs"), "report", "post", "--pr", "4"], { cwd: repo, encoding: "utf8", env, input: report("fail", null) });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /not posted: .*head is the full SHA/);
    assert.ok(!fs.existsSync(log));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("labels check: a verdict label is on PRs only, at most one", async () => {
  const { checkIssues } = await import("../workflow/lib/labels.mjs");
  const c = { ...config, labels: [...config.labels, { name: "Triage", group: "state" }], issueTypes: [] };
  assert.deepEqual(checkIssues([{ number: 4, pr: true, state: "open", labels: ["PendingReview", "Verdict:Pass"] }], c), []);
  assert.deepEqual(checkIssues([{ number: 4, pr: true, state: "open", labels: ["Verdict:Pass", "Verdict:Fail"] }], c), ["PR #4: more than one verdict: Verdict:Pass, Verdict:Fail (run apm-flow verdict 4)"]);
  assert.deepEqual(checkIssues([{ number: 3, state: "open", labels: ["Triage", "Verdict:Fail"] }], c), ["issue #3: a verdict label is for PRs only: Verdict:Fail"]);
});

test("verdict sync: a push between the read and the write does not leave a label for the old head", () => {
  const g = fakeGh({ labels: ["PendingReview"], items: [bot(report("pass", OLD), "2026-12-05T10:00:00Z")], head: OLD });
  let views = 0;
  const raced = { ...g, json: (...a) => {
    // The head moves after the first read (a push lands before the label is written).
    if (a[0] === "pr" && a[1] === "view" && ++views === 2) g.pr.headRefOid = NEW;
    return g.json(...a);
  } };
  assert.deepEqual(syncVerdict(raced, config, 4), { verdict: null, label: null, head: NEW });
  assert.deepEqual(g.pr.labels, ["PendingReview"]);
  assert.deepEqual(g.writes, []);
});
