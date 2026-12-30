import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findDuplicateOpenIssues, markerOf, normalizeTitle, validateIntakeDraft, verifyIntakeIssue } from "../shared/intake.mjs";
import { checkRequest, environment, extractDependencies, fileRequest, formatCheck, formatFile, formatVerify, kitRepo, loadUpstreamConfig, readPackage, runRequestCli, verifyRequest, withEnvironment } from "../workflow/lib/request.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin/apm-flow.mjs");

const STANDARD_CONFIG = {
  issueTypes: ["Bug", "Feature", "Task"],
  intake: { state: "Triage", guidance: "" },
  submit: { language: "en" },
  dependsPattern: "Depends on #(\\d+)",
  labels: [
    { name: "Triage", group: "state" },
    { name: "Backlog", group: "state" },
    { name: "Ready", group: "state" },
    { name: "Priority:P0", group: "priority" },
    { name: "Priority:P1", group: "priority" },
    { name: "Priority:P2", group: "priority" },
    { name: "Size:S", group: "size" },
    { name: "Size:M", group: "size" },
    { name: "Area:Kit", group: "area" },
    { name: "Area:Board", group: "area" },
  ],
};

const NO_TYPES_CONFIG = {
  issueTypes: [],
  intake: { state: "Backlog", guidance: "" },
  submit: { language: "en" },
  dependsPattern: "Depends on #(\\d+)",
  labels: [
    { name: "Triage", group: "state" },
    { name: "Backlog", group: "state" },
    { name: "Priority:P1", group: "priority" },
    { name: "Area:Core", group: "area" },
  ],
};

const CUSTOM_PRIORITY_CONFIG = {
  issueTypes: ["Bug", "Feature"],
  intake: { state: "Triage", guidance: "" },
  submit: { language: "en" },
  dependsPattern: "Blocked by #(\\d+)",
  labels: [
    { name: "Triage", group: "state" },
    { name: "Urgent", group: "priority" },
    { name: "Normal", group: "priority" },
    { name: "Low", group: "priority" },
    { name: "Area:API", group: "area" },
  ],
};

describe("validateIntakeDraft", () => {
  it("accepts a valid draft and canonicalizes case without inventing size, owner, or dependencies", () => {
    const res = validateIntakeDraft(
      { title: "Fix login timeout", body: "Steps to reproduce", type: "bug", state: "triage", labels: ["priority:p1", "area:kit"] },
      STANDARD_CONFIG,
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.errors, []);
    assert.equal(res.normalized.type, "Bug");
    assert.equal(res.normalized.state, "Triage");
    assert.deepEqual(res.normalized.labels, ["Priority:P1", "Area:Kit"]);
    assert.deepEqual(res.normalized.createLabels, ["Triage", "Priority:P1", "Area:Kit"]);
    assert.equal("size" in res.normalized, false);
    assert.equal("owner" in res.normalized, false);
    assert.equal("dependencies" in res.normalized, false);
  });

  it("rejects two priority labels (standard and custom priority names)", () => {
    const std = validateIntakeDraft(
      { title: "Double priority", type: "Bug", labels: ["Priority:P0", "Priority:P1"] },
      STANDARD_CONFIG,
    );
    assert.equal(std.ok, false);
    assert.ok(std.errors.some((e) => e.includes("Priority:P0 and Priority:P1 are both priority labels")));

    const custom = validateIntakeDraft(
      { title: "Custom double priority", type: "Feature", labels: ["Urgent", "Low"] },
      CUSTOM_PRIORITY_CONFIG,
    );
    assert.equal(custom.ok, false);
    assert.ok(custom.errors.some((e) => e.includes("Urgent and Low are both priority labels")));
  });

  it("rejects unknown or missing native type when issueTypes is non-empty", () => {
    const missing = validateIntakeDraft({ title: "No type", labels: ["Priority:P2"] }, STANDARD_CONFIG);
    assert.equal(missing.ok, false);
    assert.ok(missing.errors.some((e) => /native type is required/i.test(e)));

    const unknown = validateIntakeDraft({ title: "Bad type", type: "Epic", labels: [] }, STANDARD_CONFIG);
    assert.equal(unknown.ok, false);
    assert.ok(unknown.errors.some((e) => /unknown native type "Epic"/i.test(e)));
  });

  it("supports repositories without native types (issueTypes: []) and rejects a type when empty", () => {
    const ok = validateIntakeDraft({ title: "No native types", labels: ["Priority:P1", "Area:Core"] }, NO_TYPES_CONFIG);
    assert.equal(ok.ok, true);
    assert.equal(ok.normalized.type, null);
    assert.equal(ok.normalized.state, "Backlog");

    const bad = validateIntakeDraft({ title: "Unexpected type", type: "Bug", labels: [] }, NO_TYPES_CONFIG);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.some((e) => /issueTypes is empty/i.test(e)));
  });

  it("rejects states outside INTAKE_STATES or unconfigured in the catalog", () => {
    const outside = validateIntakeDraft({ title: "Skip intake", type: "Bug", state: "Ready", labels: [] }, STANDARD_CONFIG);
    assert.equal(outside.ok, false);
    assert.ok(outside.errors.some((e) => /not an intake state/i.test(e)));

    const unconfigured = validateIntakeDraft({ title: "Unconfigured Backlog", type: "Bug", state: "Backlog", labels: [] }, CUSTOM_PRIORITY_CONFIG);
    assert.equal(unconfigured.ok, false);
    assert.ok(unconfigured.errors.some((e) => /not configured as a state label/i.test(e)));
  });

  it("rejects unconfigured area labels and non-suggested labels like Size:M", () => {
    const res = validateIntakeDraft(
      { title: "Bad labels", type: "Task", labels: ["Area:Unknown", "Size:M", "Triage"] },
      STANDARD_CONFIG,
    );
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes('"Area:Unknown"')));
    assert.ok(res.errors.some((e) => e.includes('"Size:M"')));
    assert.ok(res.errors.some((e) => e.includes('"Triage"')));
  });
});

describe("verifyIntakeIssue and verifyRequest", () => {
  it("reports no differences when observed matches requested", () => {
    const res = verifyIntakeIssue(
      { type: "Feature", state: "Triage", priority: "Priority:P2", parent: 1251, milestone: "v1.0", projects: ["Roadmap"], dependencies: [1250] },
      { type: "Feature", labels: ["Triage", "Priority:P2", "Area:Kit"], parent: 1251, milestone: "v1.0", projects: ["Roadmap"], dependencies: [1250, 1255] },
      STANDARD_CONFIG,
    );
    assert.equal(res.ok, true);
    assert.deepEqual(res.differences, []);
    assert.equal(res.observed.type, "Feature");
    assert.equal(res.observed.state, "Triage");
    assert.equal(res.observed.priority, "Priority:P2");
  });

  it("reports every difference and never reports a requested value as observed", () => {
    const res = verifyIntakeIssue(
      { type: "Bug", state: "Triage", priority: "Urgent", parent: 10, milestone: "M1", projects: ["Board"], dependencies: [11, 12] },
      { type: null, labels: [], parent: null, milestone: null, projects: [], dependencies: [11] },
      CUSTOM_PRIORITY_CONFIG,
    );
    assert.equal(res.ok, false);
    const fields = res.differences.map((d) => d.field);
    assert.deepEqual(fields, ["type", "state", "priority", "parent", "milestone", "projects", "dependencies"]);
    assert.equal(res.observed.type, null);
    assert.equal(res.observed.state, null);
    assert.equal(res.observed.priority, null);
    assert.equal(res.observed.parent, null);
    assert.equal(res.observed.milestone, null);
    assert.deepEqual(res.observed.projects, []);
    assert.deepEqual(res.observed.dependencies, [11]);
    for (const d of res.differences) {
      assert.notDeepEqual(d.observed, d.requested);
    }
  });

  it("reads an issue back via injected gh with no real network and parses custom dependsPattern", () => {
    const ghCalls = [];
    const fakeGh = (args) => {
      ghCalls.push(args);
      return JSON.stringify({
        data: {
          repository: {
            issue: {
              number: 42,
              url: "https://github.com/acme/app/issues/42",
              title: "Fix retry",
              state: "OPEN",
              body: "Details\n\nBlocked by #10\nBlocked by #20",
              issueType: null,
              labels: { nodes: [{ name: "Triage" }, { name: "Normal" }] },
              milestone: { title: "Q2", number: 2 },
              parent: { number: 5 },
              projectItems: { nodes: [{ project: { title: "Inbox", number: 1 } }] },
            },
          },
        },
      });
    };

    const res = verifyRequest(
      42,
      { type: "Bug", state: "Triage", priority: "Urgent", parent: 5, milestone: "Q2", projects: ["Inbox"], dependencies: [10, 20] },
      { gh: fakeGh, config: CUSTOM_PRIORITY_CONFIG, repo: "acme/app" },
    );
    assert.equal(ghCalls.length, 1);
    assert.equal(res.ok, false);
    assert.equal(res.observed.type, null);
    assert.equal(res.observed.priority, "Normal");
    assert.deepEqual(res.observed.dependencies, [10, 20]);
    assert.deepEqual(res.differences.map((d) => d.field), ["type", "priority"]);
    const text = formatVerify(res);
    assert.ok(text.includes("#42: 2 difference(s)"));
    assert.ok(text.includes("observed: type=none state=Triage priority=Normal"));
  });

  it("extractDependencies handles default and custom patterns", () => {
    assert.deepEqual(extractDependencies("Depends on #12\nDepends on #3\nDepends on #12"), [3, 12]);
    assert.deepEqual(extractDependencies("Blocked by #9", "Blocked by #(\\d+)"), [9]);
  });

  it("formatCheck formats ok and error results", () => {
    const ok = checkRequest({ title: "Hello", type: "Task", labels: ["Priority:P2"] }, STANDARD_CONFIG);
    assert.match(formatCheck(ok), /^ok \(state: Triage; type: Task; labels: Priority:P2\)$/);
    const bad = checkRequest({ title: "", labels: ["Size:S"] }, STANDARD_CONFIG);
    assert.match(formatCheck(bad), /error: title is required/);
  });
});

describe("apm-flow request check CLI", () => {
  // Stub gh that exits non-zero so CLI checks in this suite never hit the live network.
  const offlineDir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-offline-gh-"));
  fs.writeFileSync(path.join(offlineDir, "gh"), "#!/bin/sh\necho offline >&2\nexit 1\n", { mode: 0o755 });
  const offlineEnv = { ...process.env, PATH: `${offlineDir}${path.delimiter}${process.env.PATH}` };

  it("exits 0 on valid draft and 1 on invalid draft with --json", () => {
    const out = execFileSync(process.execPath, [CLI, "request", "check", "--title", "Valid request", "--type", "Feature", "--label", "Priority:P2", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
      env: offlineEnv,
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.normalized.type, "Feature");

    let exitCode = 0;
    let stderr = "";
    let stdout = "";
    try {
      execFileSync(process.execPath, [CLI, "request", "check", "--title", "Bad request", "--type", "Unknown", "--label", "Priority:P0", "--label", "Priority:P1", "--json"], {
        cwd: ROOT,
        encoding: "utf8",
        env: offlineEnv,
      });
    } catch (e) {
      exitCode = e.status;
      stdout = e.stdout;
      stderr = e.stderr;
    }
    assert.equal(exitCode, 1, stderr);
    const bad = JSON.parse(stdout);
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.length >= 2);
  });

  describe("--body-file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-body-file-"));
    const body = path.join(dir, "body.md");
    const json = path.join(dir, "draft.json");
    fs.writeFileSync(body, "# Heading\n\nText `code` and $(not run)\n");
    fs.writeFileSync(json, JSON.stringify({ title: "From JSON", body: "old", type: "Task", labels: ["Priority:P2"] }));
    const run = (args, input) => spawnSync(process.execPath, [CLI, "request", "check", ...args, "--json"], { cwd: ROOT, encoding: "utf8", input, env: offlineEnv });

    it("uses the file text as the body (AC-1)", () => {
      const r = run(["--title", "T", "--body-file", body, "--type", "Bug"]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).normalized.body.startsWith("# Heading\n\nText `code` and $(not run)"), true);
    });

    it("reads stdin with - (AC-1)", () => {
      const r = run(["--title", "T", "--body-file", "-", "--type", "Bug"], "From stdin\n");
      assert.equal(r.status, 0, r.stderr);
      assert.match(JSON.parse(r.stdout).normalized.body, /^From stdin/);
    });

    it("refuses --body with --body-file, and two stdin readers (AC-2)", () => {
      const both = run(["--title", "T", "--body", "B", "--body-file", body, "--type", "Bug"]);
      assert.equal(both.status, 2);
      assert.match(both.stderr, /--body and --body-file/);
      const stdin = run(["--file", "-", "--body-file", "-"], "{}");
      assert.equal(stdin.status, 2);
      assert.match(stdin.stderr, /--file - and --body-file -/);
    });

    it("replaces only the body of the JSON draft (AC-3)", () => {
      const r = run(["--file", json, "--body-file", body]);
      assert.equal(r.status, 0, r.stderr);
      const n = JSON.parse(r.stdout).normalized;
      assert.equal(n.title, "From JSON");
      assert.match(n.body, /^# Heading/);
    });

    it("names --body-file when --file is not JSON (AC-4)", () => {
      const r = run(["--file", body, "--title", "T"]);
      assert.equal(r.status, 2);
      assert.match(r.stderr, /--body-file/);
    });
  });
});

// A fake gh over an in-memory repository: no real network. `failCreate` makes POST throw after the issue is stored,
// as a timeout does when GitHub did write the issue.
function fakeRepo({ failCreate = false, failMessage = "gh api failed (exit unknown): timeout", dropType = false, dropLabels = [], failReadback = false, rejectType = "", existing = [] } = {}) {
  const issues = [...existing];
  let readbackFailed = !failReadback;
  const calls = [];
  const gh = (args, input) => {
    calls.push({ args, input });
    const a = args.join(" ");
    if (a.startsWith("api user")) return "maintainer";
    if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
      const p = JSON.parse(input);
      // rejectType: a repository that refuses the issue type before it writes anything (the message is the error).
      if (rejectType && p.type) throw new Error(rejectType);
      const n = 100 + issues.length;
      issues.push({ number: n, html_url: `https://github.com/acme/app/issues/${n}`, title: p.title, body: p.body, labels: p.labels.filter((l) => !dropLabels.includes(l)), type: dropType ? null : (p.type ?? null) });
      if (failCreate) throw new Error(failMessage);
      return JSON.stringify({ number: n, html_url: `https://github.com/acme/app/issues/${n}` });
    }
    if (args[1] === "graphql") {
      if (!readbackFailed) {
        readbackFailed = true;
        throw new Error("gh api failed (exit unknown): timeout");
      }
      const n = Number(args.find((x) => x.startsWith("number=")).slice(7));
      const i = issues.find((x) => x.number === n);
      return JSON.stringify({ data: { repository: { issue: { number: i.number, url: i.html_url, title: i.title, state: "OPEN", body: i.body, issueType: i.type ? { name: i.type } : null, labels: { nodes: i.labels.map((name) => ({ name })) }, milestone: null, parent: null, projectItems: { nodes: [] } } } } });
    }
    if (args[0] === "api" && String(args[1]).includes("/issues?")) return JSON.stringify([issues]);
    throw new Error(`unexpected gh call: ${a}`);
  };
  return { gh, issues, calls, posts: () => calls.filter((c) => c.input !== undefined).length };
}
const DRAFT = { title: "Fix retry", body: "Details", type: "Bug", labels: ["Priority:P2"] };

const MODE_CONFIG = {
  ...STANDARD_CONFIG,
  labels: [...STANDARD_CONFIG.labels, { name: "Explore", group: "mode" }, { name: "Design", group: "mode" }, { name: "Manual", group: "mode" }, { name: "Epic", group: "mode" }],
};

describe("a draft with a mode", () => {
  const draft = { ...DRAFT, mode: "design" };
  it("accepts the catalog modes, with the catalog spelling, and refuses Epic, Manual and unknown values with the allowed list", () => {
    const ok = validateIntakeDraft(draft, MODE_CONFIG);
    assert.equal(ok.ok, true, ok.errors.join("; "));
    assert.equal(ok.normalized.mode, "Design");
    assert.deepEqual(ok.normalized.createLabels, ["Triage", "Priority:P2", "Design"]);
    for (const bad of ["Epic", "Manual", "Rush"]) {
      const r = validateIntakeDraft({ ...DRAFT, mode: bad }, MODE_CONFIG);
      assert.equal(r.ok, false);
      assert.ok(r.errors.some((e) => e.includes(`unknown mode "${bad}"`) && e.includes("allowed: Explore, Design")), r.errors.join("; "));
    }
    assert.equal(validateIntakeDraft(DRAFT, MODE_CONFIG).normalized.mode, null);
    assert.match(formatCheck(checkRequest(draft, MODE_CONFIG)), /; mode: Design\)$/);
  });

  it("still refuses a mode in the labels list", () => {
    const r = validateIntakeDraft({ ...DRAFT, labels: ["Design"] }, MODE_CONFIG);
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /not an allowed intake label/.test(e)));
  });

  it("sends the mode label in the create request", () => {
    const repo = fakeRepo();
    const r = fileRequest(draft, { gh: repo.gh, config: MODE_CONFIG, repo: "acme/app", requestId: "mode-1" });
    assert.equal(r.ok, true, formatFile(r));
    assert.deepEqual(JSON.parse(repo.calls.find((c) => c.input).input).labels, ["Triage", "Priority:P2", "Design"]);
  });

  it("reports a missing mode label as a difference with a recover command", () => {
    const repo = fakeRepo({ dropLabels: ["Design"] });
    const r = fileRequest(draft, { gh: repo.gh, config: MODE_CONFIG, repo: "acme/app", requestId: "mode-2" });
    assert.equal(r.ok, false);
    assert.deepEqual(r.differences.map((d) => [d.field, d.requested]), [["label", "Design"]]);
    assert.deepEqual(r.recovery, ["gh api -X POST repos/acme/app/issues/100/labels -f 'labels[]=Design'"]);
    assert.match(formatFile(r), /recover: gh api -X POST/);
  });

  it("after a failed readback the retry is the same request file, which still reports a dropped mode label", () => {
    const repo = fakeRepo({ failReadback: true, dropLabels: ["Design"] });
    const first = fileRequest(draft, { gh: repo.gh, config: MODE_CONFIG, repo: "acme/app", requestId: "mode-4" });
    assert.equal(first.ok, false);
    assert.match(first.retry, /^run the same command again with --request-id mode-4;/);
    assert.doesNotMatch(first.retry, /request verify/);
    const again = fileRequest(draft, { gh: repo.gh, config: MODE_CONFIG, repo: "acme/app", requestId: "mode-4" });
    assert.equal(again.ok, false);
    assert.deepEqual(again.differences.map((d) => [d.field, d.requested]), [["label", "Design"]]);
    assert.equal(repo.posts(), 1);
  });

  it("a retry with the same request id creates no second issue and sends the label once", () => {
    const repo = fakeRepo({ failCreate: true });
    const first = fileRequest(draft, { gh: repo.gh, config: MODE_CONFIG, repo: "acme/app", requestId: "mode-3" });
    assert.equal(first.uncertain, true);
    const second = fileRequest(draft, { gh: repo.gh, config: MODE_CONFIG, repo: "acme/app", requestId: "mode-3" });
    assert.equal(second.ok, true);
    assert.equal(repo.posts(), 1);
    assert.equal(repo.issues[0].labels.filter((l) => l === "Design").length, 1);
  });
});

describe("fileRequest", () => {
  it("creates once with the marker on the last line, then reads back ok", () => {
    const repo = fakeRepo();
    const r = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "req-1" });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    const payload = JSON.parse(repo.calls.find((c) => c.input).input);
    assert.deepEqual(payload.labels, ["Triage", "Priority:P2"]);
    assert.equal(payload.type, "Bug");
    assert.equal(markerOf(payload.body), "req-1");
  });

  it("an uncertain create then a retry finds the issue by its marker and makes no second POST", () => {
    const repo = fakeRepo({ failCreate: true });
    const first = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "req-2" });
    assert.equal(first.ok, false);
    assert.equal(first.uncertain, true);
    assert.equal(first.requestId, "req-2");
    const second = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "req-2" });
    assert.equal(second.ok, true);
    assert.equal(second.recovered, true);
    assert.equal(repo.posts(), 1);
    assert.equal(repo.issues.length, 1);
  });

  it("reports a missing native type as a discrepancy with a recovery action, not success", () => {
    const repo = fakeRepo({ dropType: true });
    const r = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "req-3" });
    assert.equal(r.ok, false);
    assert.equal(r.observed.type, null);
    assert.deepEqual(r.differences.map((d) => d.field), ["type"]);
    assert.deepEqual(r.recovery, ["gh api -X PATCH repos/acme/app/issues/100 -f type=Bug"]);
    assert.match(formatFile(r), /recover: gh api -X PATCH/);
  });

  it("uses the configured intake state by default and only a permitted explicit state replaces it", () => {
    const a = fakeRepo();
    fileRequest(DRAFT, { gh: a.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "s-1" });
    assert.equal(JSON.parse(a.calls.find((c) => c.input).input).labels[0], "Triage");
    const b = fakeRepo();
    const ok = fileRequest({ ...DRAFT, state: "Backlog" }, { gh: b.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "s-2" });
    assert.equal(ok.ok, true);
    assert.equal(JSON.parse(b.calls.find((c) => c.input).input).labels[0], "Backlog");
    for (const bad of [{ state: "Ready" }, { labels: ["Ready"] }, { labels: ["Size:S"] }]) {
      const c = fakeRepo();
      const r = fileRequest({ ...DRAFT, ...bad }, { gh: c.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "s-3" });
      assert.equal(r.ok, false);
      assert.equal(r.stage, "validate");
      assert.equal(c.calls.length, 0);
    }
  });

  it("files without a native type when the repository has no issueTypes", () => {
    const repo = fakeRepo();
    const r = fileRequest({ title: "Plain", body: "x" }, { gh: repo.gh, config: NO_TYPES_CONFIG, repo: "acme/app", requestId: "n-1" });
    assert.equal(r.ok, true);
    assert.equal("type" in JSON.parse(repo.calls.find((c) => c.input).input), false);
  });

  it("recovers a custom priority label by its catalog name", () => {
    const repo = fakeRepo();
    const r = fileRequest({ title: "T", type: "Bug", labels: ["Urgent"] }, { gh: repo.gh, config: CUSTOM_PRIORITY_CONFIG, repo: "acme/app", requestId: "c-1" });
    assert.equal(r.ok, true);
    assert.equal(r.observed.priority, "Urgent");
  });

  it("a privacy refusal on the write is final, not uncertain", () => {
    const gh = (args, input) => {
      if (input !== undefined) throw new Error("GitHub publication refused: private content");
      if (args[1] === "user") return "maintainer";
      return "[[]]";
    };
    const r = fileRequest(DRAFT, { gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "p-1" });
    assert.equal(r.ok, false);
    assert.equal(r.stage, "privacy");
    assert.equal(r.uncertain, undefined);
  });

  it("an existing marker in the draft body is replaced and a bad request id is refused", () => {
    const repo = fakeRepo();
    fileRequest({ ...DRAFT, body: "Hi\n<!-- apm:request evil -->" }, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "m-1" });
    assert.equal(markerOf(JSON.parse(repo.calls.find((c) => c.input).input).body), "m-1");
    const bad = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "a b" });
    assert.equal(bad.ok, false);
  });
});

describe("fileRequest review fixes", () => {
  const filed = (id, labels, type = "Bug") => ({ number: 7, html_url: "https://github.com/acme/app/issues/7", title: "Fix retry", body: `Details\n\n<!-- apm:request ${id} -->`, labels, type });

  it("an issue found by marker that moved past intake is reported as found, with no move-back advice", () => {
    const repo = fakeRepo({ existing: [filed("r-1", ["Ready", "Priority:P2"])] });
    const r = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "r-1" });
    assert.equal(r.ok, true);
    assert.equal(r.recovered, true);
    assert.deepEqual(r.recovery, []);
    assert.match(r.note, /already in state Ready/);
    assert.equal(repo.posts(), 0);
  });

  it("a priority or state difference removes the observed label before it adds the wanted one", () => {
    const repo = fakeRepo({ existing: [filed("r-2", ["Triage", "Priority:P1"])] });
    const r = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "r-2" });
    assert.equal(r.ok, false);
    assert.deepEqual(r.recovery, [
      "gh api -X DELETE repos/acme/app/issues/7/labels/Priority%3AP1",
      "gh api -X POST repos/acme/app/issues/7/labels -f 'labels[]=Priority:P2'",
    ]);
    const bk = fakeRepo({ existing: [filed("r-3", ["Backlog", "Priority:P2"])] });
    const s = fileRequest(DRAFT, { gh: bk.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "r-3" });
    assert.deepEqual(s.recovery, ["gh api -X DELETE repos/acme/app/issues/7/labels/Backlog", "gh api -X POST repos/acme/app/issues/7/labels -f 'labels[]=Triage'"]);
  });

  it("quotes a native type with a space in the recovery line and keeps the priority in the retry line", () => {
    const config = { ...STANDARD_CONFIG, issueTypes: ["Bug", "User Story"] };
    const repo = fakeRepo({ dropType: true });
    const r = fileRequest({ ...DRAFT, type: "User Story" }, { gh: repo.gh, config, repo: "acme/app", requestId: "q-1" });
    assert.deepEqual(r.recovery, ["gh api -X PATCH repos/acme/app/issues/100 -f 'type=User Story'"]);
    const failing = (args, input) => {
      if (args[1] === "graphql") throw new Error("boom");
      return repo.gh(args, input);
    };
    const t = fileRequest({ ...DRAFT, type: "User Story" }, { gh: failing, config, repo: "acme/app", requestId: "q-2" });
    assert.equal(t.stage, "readback");
    assert.equal(t.retry, "apm-flow request verify 101 --type 'User Story' --state Triage --priority Priority:P2");
  });

  it("a definite 4xx refusal gives the GitHub message and no retry advice; a 5xx or a timeout stays uncertain", () => {
    const refused = fakeRepo({ failCreate: true, failMessage: "gh api failed (exit 1): Validation Failed (HTTP 422)" });
    // No type in the payload, so the HTTP 422 has no retry: the refusal is final.
    const r = fileRequest({ title: "Plain", body: "x" }, { gh: refused.gh, config: NO_TYPES_CONFIG, repo: "acme/app", requestId: "e-1" });
    assert.equal(r.uncertain, false);
    assert.equal(r.retry, undefined);
    assert.match(r.errors[0], /Validation Failed \(HTTP 422\)/);
    for (const message of ["gh api failed (exit 1): HTTP 502", "gh api failed (exit 1): HTTP 429", "gh api failed (exit 1): HTTP 408"]) {
      const repo = fakeRepo({ failCreate: true, failMessage: message });
      const u = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "e-2" });
      assert.equal(u.uncertain, true, message);
      assert.match(u.retry, /--request-id e-2/);
    }
  });
});

describe("makeGh ghInput", () => {
  it("refuses a private payload on stdin before gh runs", async () => {
    const { makeGh } = await import("../workflow/lib/github.mjs");
    const { ghInput } = makeGh(ROOT);
    assert.throws(() => ghInput(["api", "-X", "POST", "repos/acme/app/issues", "--input", "-"], JSON.stringify({ body: "see /Users/someone/secret/file.txt" })), /publication refused/);
  });

  it("reads a relative file flag from the gh root, not the process directory", async () => {
    const { makeGh } = await import("../workflow/lib/github.mjs");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-root-"));
    try {
      fs.writeFileSync(path.join(dir, "note.txt"), "see /Users/someone/secret/file.txt");
      const { ghInput } = makeGh(dir);
      assert.throws(() => ghInput(["api", "-X", "POST", "repos/acme/app/issues", "--input", "-", "-F", "extra=@note.txt"], JSON.stringify({ body: "clean" })), /publication refused/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // A fake gh on PATH runs the real guard process, as the agent gh wrapper does: the guard sees argv only.
  const withGuardedGh = async (run) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-fake-gh-"));
    const oldPath = process.env.PATH;
    try {
      fs.writeFileSync(path.join(dir, "gh"), `#!/bin/sh\n"${process.execPath}" "${path.join(ROOT, "bin/apm-privacy-guard.mjs")}" "$@" || exit 1\nprintf '%s\\n' "$@"\n`, { mode: 0o755 });
      process.env.PATH = `${dir}${path.delimiter}${oldPath}`;
      const { makeGh } = await import("../workflow/lib/github.mjs");
      return run(makeGh(ROOT).ghInput);
    } finally {
      process.env.PATH = oldPath;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const create = ["api", "-X", "POST", "repos/acme/app/issues", "--input", "-"];

  it("passes a clean payload through the real guard process", async () => {
    await withGuardedGh((ghInput) => {
      const seen = ghInput(create, JSON.stringify({ title: "t", body: "clean text" })).split("\n");
      const file = seen[seen.indexOf("--input") + 1];
      assert.ok(path.isAbsolute(file), "gh gets a file path, not a stream");
      assert.equal(fs.existsSync(path.dirname(file)), false, "the temporary directory is removed after gh returns");
    });
  });

  it("refuses a private payload through the real guard process", async () => {
    await withGuardedGh((ghInput) => {
      assert.throws(() => ghInput(create, JSON.stringify({ body: "see /Users/someone/secret/file.txt" })), /publication refused/);
    });
  });
});

describe("the create retries without the type only after HTTP 422", () => {
  const typeOf = (c) => JSON.parse(c.input).type;
  for (const upstream of [false, true]) {
    it(`HTTP 422 on a typed create files once more without the type (upstream: ${upstream})`, () => {
      const repo = fakeRepo({ rejectType: "gh api failed (exit 1): Validation Failed (HTTP 422)" });
      const r = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "t-1", upstream });
      assert.equal(r.created, true);
      const posts = repo.calls.filter((c) => c.input !== undefined);
      assert.deepEqual(posts.map(typeOf), ["Bug", undefined]);
      assert.equal(repo.issues.length, 1);
      // The missing type is reported by the readback.
      assert.deepEqual(r.differences.map((d) => d.field), ["type"]);
      // A PATCH of the refused type would fail again: no recover line for it, and a note says what happened.
      assert.deepEqual(r.recovery, []);
      assert.ok(!formatFile(r).includes("recover:"), formatFile(r));
      assert.match(r.note, /GitHub refused type Bug \(HTTP 422\); the issue was filed without it/);
      assert.match(formatFile(r), /^note: GitHub refused type Bug/m);
    });
  }

  it("without the retry, a missing type keeps its recover line", () => {
    const repo = fakeRepo({ dropType: true });
    const r = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "t-4" });
    assert.deepEqual(r.recovery, ["gh api -X PATCH repos/acme/app/issues/100 -f type=Bug"]);
    assert.equal(r.note, undefined);
  });

  it("any other failure is not retried: the first create may have filed the issue", () => {
    for (const message of ["gh api failed (exit 1): HTTP 502", "gh api failed (exit 1): HTTP 403", "gh api failed (exit unknown): timeout"]) {
      const repo = fakeRepo({ rejectType: message });
      const r = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "t-2" });
      assert.equal(r.ok, false, message);
      assert.equal(repo.posts(), 1, message);
    }
  });

  it("a 422 on a create that has no type is final", () => {
    const repo = fakeRepo({ failCreate: true, failMessage: "gh api failed (exit 1): HTTP 422" });
    const r = fileRequest({ title: "Plain", body: "x" }, { gh: repo.gh, config: NO_TYPES_CONFIG, repo: "acme/app", requestId: "t-3" });
    assert.equal(r.ok, false);
    assert.equal(repo.posts(), 1);
  });
});

describe("request file --upstream (fake gh)", () => {
  const KIT = "acme/widgets";
  // A fake gh that fails the test when any call names another repository.
  const kitOnly = (repo) => (args, input) => {
    const a = args.join(" ");
    if (!a.startsWith("api user")) assert.ok(a.includes(KIT) || a.includes("name=widgets"), `gh call outside ${KIT}: ${a}`);
    return repo.gh(args, input);
  };

  it("files with every gh call on the kit repository and reads back there", () => {
    const repo = fakeRepo();
    const r = fileRequest(DRAFT, { gh: kitOnly(repo), config: STANDARD_CONFIG, repo: KIT, requestId: "u-1", upstream: true });
    assert.equal(r.ok, true);
    assert.equal(r.created, true);
    assert.ok(repo.calls.some((c) => c.args.includes(`repos/${KIT}/issues`)));
    assert.ok(repo.calls.some((c) => c.args.includes("owner=acme") && c.args.includes("name=widgets")));
  });

  it("a readback difference is a note with no recover line, and the command succeeds", () => {
    const repo = fakeRepo({ dropType: true });
    const r = fileRequest(DRAFT, { gh: repo.gh, config: STANDARD_CONFIG, repo: KIT, requestId: "u-2", upstream: true });
    assert.equal(r.ok, true);
    assert.deepEqual(r.differences.map((d) => d.field), ["type"]);
    assert.deepEqual(r.recovery, []);
    const text = formatFile(r);
    assert.match(text, /^note: .*type.* \(the kit's maintainer triages it\)$/m);
    assert.ok(!text.includes("recover:"), text);
    // The same difference on the local path is a failure with a repair command.
    const local = fakeRepo({ dropType: true });
    const l = fileRequest(DRAFT, { gh: local.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "u-3" });
    assert.equal(l.ok, false);
    assert.match(formatFile(l), /recover:/);
  });

  it("a failed readback on the upstream path still reports the filed issue and succeeds", () => {
    const repo = fakeRepo();
    const gh = (args, input) => {
      if (args[1] === "graphql") throw new Error("boom");
      return repo.gh(args, input);
    };
    const r = fileRequest(DRAFT, { gh, config: STANDARD_CONFIG, repo: KIT, requestId: "u-4", upstream: true });
    assert.equal(r.ok, true);
    assert.equal(r.number, 100);
    assert.match(formatFile(r), /note: readback failed: boom/);
  });

  it("a validation failure or a privacy refusal still fails the upstream path", () => {
    const bad = fakeRepo();
    const v = fileRequest({ ...DRAFT, type: "Nope" }, { gh: bad.gh, config: STANDARD_CONFIG, repo: KIT, requestId: "u-5", upstream: true });
    assert.equal(v.ok, false);
    assert.equal(bad.calls.length, 0);
    const gh = (args, input) => {
      if (input !== undefined) throw new Error("GitHub publication refused: private content");
      return args[1] === "user" ? "maintainer" : "[[]]";
    };
    assert.equal(fileRequest(DRAFT, { gh, config: STANDARD_CONFIG, repo: KIT, requestId: "u-6", upstream: true }).stage, "privacy");
  });
});

describe("intake label rule (check and file, local and upstream)", () => {
  const CONFIG = {
    ...STANDARD_CONFIG,
    labels: [...STANDARD_CONFIG.labels, { name: "Design", group: "mode" }, { name: "Verdict:Pass", group: "verdict" }, { name: "Working", group: "state" }],
  };
  const refused = [
    ["a size label", { labels: ["Size:S"] }],
    ["a mode label", { labels: ["Design"] }],
    ["a verdict label", { labels: ["Verdict:Pass"] }],
    ["an extra state label", { labels: ["Backlog"] }],
    ["a state other than Triage or Backlog", { state: "Ready" }],
    ["a working state", { state: "Working" }],
  ];
  for (const [what, extra] of refused) {
    for (const upstream of [false, true]) {
      it(`refuses ${what} before any gh write (upstream: ${upstream})`, () => {
        const draft = { ...DRAFT, ...extra };
        assert.equal(checkRequest(draft, CONFIG).ok, false);
        const repo = fakeRepo();
        const r = fileRequest(draft, { gh: repo.gh, config: CONFIG, repo: "acme/widgets", requestId: "l-1", upstream });
        assert.equal(r.ok, false);
        assert.equal(r.stage, "validate");
        assert.equal(repo.calls.length, 0);
      });
    }
  }
});

describe("kit facts moved into request.mjs", () => {
  it("the kit repository comes from package.json, or APM_FEEDBACK_REPO", () => {
    for (const repository of ["github:acme/widgets", "acme/widgets", "https://github.com/acme/widgets", "git+https://github.com/acme/widgets.git", { type: "git", url: "git@github.com:acme/widgets.git" }]) {
      assert.equal(kitRepo({ repository }, {}), "acme/widgets", JSON.stringify(repository));
    }
    assert.equal(kitRepo({ repository: "github:acme/widgets" }, { APM_FEEDBACK_REPO: "octocat/fork" }), "octocat/fork");
    assert.throws(() => kitRepo({}, {}), /repository is unknown/);
    assert.throws(() => kitRepo({}, { APM_FEEDBACK_REPO: "not a slug" }), /owner\/repo/);
    // The shipped package.json names a repository, so an installed CLI always knows where to file.
    assert.match(kitRepo(readPackage(ROOT), {}), /^[\w.-]+\/[\w.-]+$/);
  });

  it("the environment lists versions only and goes before the marker", () => {
    const env = environment("9.9.9");
    assert.equal(env[0], "apm-flow 9.9.9");
    assert.match(env[1], /^Node v/);
    const body = withEnvironment("it hangs\n", env);
    assert.match(body, /^it hangs\n\n### Environment\n\n- apm-flow 9\.9\.9\n- Node v/);
    assert.equal(withEnvironment("", env).startsWith("### Environment"), true);
    assert.ok(!body.includes(os.homedir()), "home directory leaked");
    assert.ok(!body.includes(process.cwd()), "working directory leaked");
  });

  it("the kit's config is read through gh from the kit repository, and a failure stops before any write", () => {
    const calls = [];
    const text = fs.readFileSync(path.join(ROOT, ".github/apm/config.yml"), "utf8");
    // This simulates a repository that still has the old path: the new path answers 404 and the old path is read. The text is the current file.
    const config = loadUpstreamConfig((args) => {
      calls.push(args);
      if (args[1].endsWith(".github/apm/config.yml")) throw new Error("gh: Not Found (HTTP 404)");
      return text;
    }, "acme/widgets", "/somewhere");
    assert.equal(calls[0][1], "repos/acme/widgets/contents/.github/apm/config.yml");
    assert.equal(calls[1][1], "repos/acme/widgets/contents/.github/apm.example.yml");
    assert.ok(config.labels.some((l) => l.name === "Triage"));
    assert.equal(config.root, "/somewhere");
    assert.throws(() => loadUpstreamConfig(() => { throw new Error("HTTP 404"); }, "acme/widgets", "/x"), /cannot read .*neither exists/);
    assert.throws(() => loadUpstreamConfig(() => { throw new Error("HTTP 500"); }, "acme/widgets", "/x"), /cannot read .*HTTP 500/);
    assert.throws(() => loadUpstreamConfig(() => "labels: [", "acme/widgets", "/x"), /invalid/);
  });
});

describe("apm-flow request file --upstream CLI", () => {
  // A stub gh (a node script on PATH) that logs its arguments and answers like the kit repository. Outside any git
  // repository: --upstream needs no local checkout.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-upstream-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "apm-upstream-cwd-"));
  const log = path.join(dir, "calls.jsonl");
  const state = path.join(dir, "issue.json");
  const stub = (failPost = "") => `#!${process.execPath}
const fs = process.getBuiltinModule("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const a = args.join(" ");
if (a.startsWith("api user")) console.log("tester");
else if (a.includes("contents/.github/apm/config.yml")) { console.error("gh: Not Found (HTTP 404)"); process.exit(1); }
else if (a.includes("contents/")) process.stdout.write(fs.readFileSync(${JSON.stringify(path.join(ROOT, ".github/apm/config.yml"))}, "utf8"));
else if (args[1] === "-X" && args[2] === "POST") {
  ${failPost ? `console.error(${JSON.stringify(failPost)}); process.exit(1);` : `const p = JSON.parse(fs.readFileSync(args[args.indexOf("--input") + 1], "utf8")); fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(p)); console.log(JSON.stringify({ number: 5, html_url: "https://github.com/acme/widgets/issues/5" }));`}
} else if (args[1] === "graphql") {
  const p = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, "utf8"));
  console.log(JSON.stringify({ data: { repository: { issue: { number: 5, url: "u", title: p.title, state: "OPEN", body: p.body, issueType: p.type ? { name: p.type } : null, labels: { nodes: p.labels.map((name) => ({ name })) }, milestone: null, parent: null, projectItems: { nodes: [] } } } } }));
} else console.log("[[]]");
`;
  const run = (args, failPost) => {
    fs.rmSync(log, { force: true });
    fs.writeFileSync(path.join(dir, "gh"), stub(failPost), { mode: 0o755 });    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: outside, encoding: "utf8", env: { ...process.env, APM_FEEDBACK_REPO: "acme/widgets", PATH: `${dir}${path.delimiter}${process.env.PATH}` } });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { ...r, calls };
  };
  const issueBody = () => JSON.parse(fs.readFileSync(state, "utf8")).body;

  it("files on the kit repository from any directory, with the version facts", () => {
    const r = run(["request", "file", "--upstream", "--title", "doctor hangs", "--body", "it hangs", "--type", "Bug", "--label", "Priority:P1"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^#5: created/);
    const paths = r.calls.map((c) => c.find((a) => a.startsWith("repos/")) ?? "").filter(Boolean);
    assert.ok(paths.includes("repos/acme/widgets/contents/.github/apm/config.yml"), "the new path is asked first");
    assert.ok(paths.includes("repos/acme/widgets/contents/.github/apm.example.yml"), "the old path after a 404");
    assert.ok(paths.includes("repos/acme/widgets/issues"));
    assert.ok(paths.every((p) => p.startsWith("repos/acme/widgets/")), paths.join(", "));
    assert.match(issueBody(), /^it hangs\n\n### Environment\n\n- apm-flow /);
    assert.match(issueBody(), /<!-- apm:request [\w-]+ -->$/);
  });

  it("--no-env leaves the version facts out", () => {
    const r = run(["request", "file", "--upstream", "--no-env", "--title", "t", "--body", "x", "--type", "Bug"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(!issueBody().includes("Environment"));
  });

  it("request check --upstream validates against the kit's labels and writes nothing", () => {
    const ok = run(["request", "check", "--upstream", "--title", "t", "--type", "Bug"]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const bad = run(["request", "check", "--upstream", "--title", "t", "--type", "Bug", "--label", "Size:S"]);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /not an allowed intake label/);
    assert.ok(bad.calls.every((c) => !c.includes("POST")));
  });

  it("a gh failure on the create prints gh's own error, never the body", () => {
    const r = run(["request", "file", "--upstream", "--title", "t", "--body", "SECRETBODY", "--type", "Bug"], "HTTP 401: Bad credentials");
    assert.equal(r.status, 1);
    assert.match(r.stdout, /HTTP 401: Bad credentials/);
    assert.ok(!(r.stdout + r.stderr).includes("SECRETBODY"), r.stdout + r.stderr);
  });

  it("--upstream is refused on verify, and the old feedback command is gone", () => {
    assert.equal(run(["request", "verify", "5", "--upstream"]).status, 2);
    const gone = run(["feedback", "bug", "--title", "t", "x"]);
    assert.equal(gone.status, 2);
    assert.match(gone.stderr, /Unknown command "feedback"/);
    assert.deepEqual(gone.calls, []);
  });
});

describe("title normalization and duplicate open-issue checks", () => {
  it("normalizeTitle strips markers, recognized leading agent prefixes, extra whitespace, and lowercases while preserving other brackets", () => {
    assert.equal(normalizeTitle("  [agy]   Fix   login\tbug  "), "fix login bug");
    assert.equal(normalizeTitle("[codex] [agy:gemini] Fix login bug <!-- apm:request id-1 -->"), "fix login bug");
    assert.equal(normalizeTitle("[codex]修复登录"), "修复登录");
    assert.equal(normalizeTitle("[agy:claude-gpt]Fix login"), "fix login");
    assert.equal(normalizeTitle("[iOS] Fix login"), "[ios] fix login");
    assert.equal(normalizeTitle("[Android] Fix login"), "[android] fix login");
    assert.notEqual(normalizeTitle("[iOS] Fix login"), normalizeTitle("[Android] Fix login"));
    assert.equal(normalizeTitle("[agy] [iOS] Fix login"), "[ios] fix login");
    assert.equal(normalizeTitle("FIX LOGIN BUG"), "fix login bug");
    assert.notEqual(normalizeTitle("Fix login bug"), normalizeTitle("Fix logout bug"));
    assert.equal(normalizeTitle("Fix [agy] login"), "fix [agy] login");
    assert.equal(normalizeTitle("[two words] Fix"), "[two words] fix");
    assert.equal(normalizeTitle("[agy]"), "");
    assert.equal(normalizeTitle(null), "");
  });

  it("findDuplicateOpenIssues matches open non-PR issues and skips PRs, closed issues, and empty titles", () => {
    const issues = [
      { number: 10, title: "[codex] Fix retry", state: "open" },
      { number: 11, title: "Fix retry", state: "open", pull_request: { url: "https://example/pr/11" } },
      { number: 12, title: "Fix retry", state: "closed" },
      { number: 13, title: "Other issue", state: "open" },
    ];
    assert.deepEqual(findDuplicateOpenIssues("  [agy]  fix   retry ", issues).map((i) => i.number), [10]);
    assert.deepEqual(findDuplicateOpenIssues("[agy]", issues), []);
  });

  it("checkRequest warns by default, fails under error, skips under off, and stays compatible with 2 args and offline failures", () => {
    const openIssues = [{ number: 12, title: "[codex] Fix retry", state: "open" }];
    // Two-argument caller keeps exact shape with no warnings.
    const twoArg = checkRequest(DRAFT, STANDARD_CONFIG);
    assert.equal(twoArg.ok, true);
    assert.equal(twoArg.warnings, undefined);
    assert.equal(formatCheck(twoArg), "ok (state: Triage; type: Bug; labels: Priority:P2)");

    // Default (missing duplicateTitle key -> warn): ok true, warning attached and formatted.
    const warned = checkRequest(DRAFT, STANDARD_CONFIG, { openIssues });
    assert.equal(warned.ok, true);
    assert.deepEqual(warned.warnings, ["open issue with the same normalized title: #12 [codex] Fix retry"]);
    assert.match(formatCheck(warned), /^ok \(state: Triage; type: Bug; labels: Priority:P2\)\nwarning: open issue with the same normalized title: #12 \[codex\] Fix retry$/);

    // Strict mode (error): ok false with error message.
    const strictCfg = { ...STANDARD_CONFIG, intake: { ...STANDARD_CONFIG.intake, duplicateTitle: "error" } };
    const errored = checkRequest(DRAFT, strictCfg, { openIssues });
    assert.equal(errored.ok, false);
    assert.deepEqual(errored.errors, ["open issue with the same normalized title: #12 [codex] Fix retry"]);
    assert.match(formatCheck(errored), /^error: open issue with the same normalized title: #12 \[codex\] Fix retry$/);

    // Off mode: skips gh lookup entirely.
    let ghCalled = false;
    const offCfg = { ...STANDARD_CONFIG, intake: { ...STANDARD_CONFIG.intake, duplicateTitle: "off" } };
    const off = checkRequest(DRAFT, offCfg, { gh: () => { ghCalled = true; return "[[]]"; }, repo: "acme/app" });
    assert.equal(off.ok, true);
    assert.equal(off.warnings, undefined);
    assert.equal(ghCalled, false);

    // Offline / failing gh in checkRequest skips lookup cleanly.
    const offline = checkRequest(DRAFT, strictCfg, { gh: () => { throw new Error("network down"); }, repo: "acme/app" });
    assert.equal(offline.ok, true);
    assert.equal(offline.warnings, undefined);
  });

  it("fileRequest warns under default warn, fails before any write under error, skips under off, and excludes its own marker on retry", () => {
    const existingDup = { number: 42, html_url: "https://github.com/acme/app/issues/42", title: "[agy] Fix retry", state: "open", body: "Other body", labels: ["Triage"], type: "Bug" };

    // Warn mode: creates issue, exits ok, attaches warning, formats warning line.
    const warnRepo = fakeRepo({ existing: [existingDup] });
    const warnRes = fileRequest(DRAFT, { gh: warnRepo.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "dup-w1" });
    assert.equal(warnRes.ok, true);
    assert.equal(warnRes.created, true);
    assert.deepEqual(warnRes.warnings, ["open issue with the same normalized title: #42 [agy] Fix retry"]);
    assert.match(formatFile(warnRes), /^warning: open issue with the same normalized title: #42 \[agy\] Fix retry$/m);

    // Error mode: fails before any POST write.
    const strictCfg = { ...STANDARD_CONFIG, intake: { ...STANDARD_CONFIG.intake, duplicateTitle: "error" } };
    const errRepo = fakeRepo({ existing: [existingDup] });
    const errRes = fileRequest(DRAFT, { gh: errRepo.gh, config: strictCfg, repo: "acme/app", requestId: "dup-e1" });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.stage, "validate");
    assert.deepEqual(errRes.errors, ["open issue with the same normalized title: #42 [agy] Fix retry"]);
    assert.equal(errRepo.posts(), 0);

    // Off mode: makes no state=open lookup.
    const offCfg = { ...STANDARD_CONFIG, intake: { ...STANDARD_CONFIG.intake, duplicateTitle: "off" } };
    const offRepo = fakeRepo({ existing: [existingDup] });
    const offRes = fileRequest(DRAFT, { gh: offRepo.gh, config: offCfg, repo: "acme/app", requestId: "dup-o1" });
    assert.equal(offRes.ok, true);
    assert.equal(offRes.warnings, undefined);
    assert.equal(offRepo.calls.some((c) => String(c.args[1]).includes("state=open")), false);

    // Marker retry exclusion: retrying with the same --request-id does not warn or fail against its own issue.
    const ownIssue = { number: 55, html_url: "https://github.com/acme/app/issues/55", title: "Fix retry", state: "open", body: "Details\n\n<!-- apm:request dup-retry -->", labels: ["Triage", "Priority:P2"], type: "Bug" };
    const retryRepo = fakeRepo({ existing: [ownIssue] });
    const retryRes = fileRequest(DRAFT, { gh: retryRepo.gh, config: strictCfg, repo: "acme/app", requestId: "dup-retry" });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.recovered, true);
    assert.equal(retryRes.warnings, undefined);
    assert.equal(retryRepo.posts(), 0);
  });

  it("runRequestCli request check handles warn/json, non-callable gh, and missing repo slug safely", () => {
    const run = ({ makeGh, repoSlug, json = false }) => {
      const out = [];
      const code = runRequestCli({
        sub: "check",
        rootFor: () => ROOT,
        kit: { packageRoot: ROOT, version: "0.0.0" },
        flag: (name) => name === "--json" && json,
        option: (name, fallback) => ({ "--title": "Fix retry", "--type": "Bug", "--body": "Details" }[name] ?? fallback),
        options: () => [],
        positional: () => [],
        fail: (m) => { throw new Error(m); },
        makeGh,
        repoSlug,
        log: (m) => out.push(m),
        warn: () => {},
        cwd: ROOT,
        env: process.env,
      });
      return { code, out: out.join("\n") };
    };

    // Matching open issue in --json mode keeps exit 0 and emits one valid JSON document.
    const withDup = run({
      json: true,
      repoSlug: () => "acme/app",
      makeGh: () => ({ gh: () => JSON.stringify([[{ number: 9, title: "[agy] Fix retry", state: "open" }]]) }),
    });
    assert.equal(withDup.code, 0);
    const parsed = JSON.parse(withDup.out);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.warnings, ["open issue with the same normalized title: #9 [agy] Fix retry"]);

    // Non-callable makeGh (like test/workflow-config-renamed.test.mjs) skips lookup cleanly.
    const noGh = run({ repoSlug: () => "acme/app", makeGh: () => ({}) });
    assert.equal(noGh.code, 0);
    assert.doesNotMatch(noGh.out, /warning:/);

    // Missing repo slug skips lookup cleanly.
    const noSlug = run({ repoSlug: () => { throw new Error("no remote"); }, makeGh: () => ({ gh: () => { throw new Error("should not call"); } }) });
    assert.equal(noSlug.code, 0);
    assert.doesNotMatch(noSlug.out, /warning:/);

    // Local fallback slug (no origin remote) skips lookup cleanly without calling gh.
    let ghCalledForLocal = false;
    const localSlug = run({
      repoSlug: () => "local/my-folder",
      makeGh: () => ({ gh: () => { ghCalledForLocal = true; return JSON.stringify([[{ number: 9, title: "Fix retry", state: "open" }]]); } }),
    });
    assert.equal(localSlug.code, 0);
    assert.equal(ghCalledForLocal, false);
    assert.doesNotMatch(localSlug.out, /warning:/);
  });
});
