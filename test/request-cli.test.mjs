import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { markerOf, validateIntakeDraft, verifyIntakeIssue } from "../shared/intake.mjs";
import { checkRequest, extractDependencies, fileRequest, formatCheck, formatFile, formatVerify, verifyRequest } from "../workflow/lib/request.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin/apm-flow.mjs");

const STANDARD_CONFIG = {
  issueTypes: ["Bug", "Feature", "Task"],
  intake: { state: "Triage", language: "en", guidance: "" },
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
  intake: { state: "Backlog", language: "", guidance: "" },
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
  intake: { state: "Triage", language: "en", guidance: "" },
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
  it("exits 0 on valid draft and 1 on invalid draft with --json", () => {
    const out = execFileSync(process.execPath, [CLI, "request", "check", "--title", "Valid request", "--type", "Feature", "--label", "Priority:P2", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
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
});

// A fake gh over an in-memory repository: no real network. `failCreate` makes POST throw after the issue is stored,
// as a timeout does when GitHub did write the issue.
function fakeRepo({ failCreate = false, failMessage = "gh api failed (exit unknown): timeout", dropType = false, existing = [] } = {}) {
  const issues = [...existing];
  const calls = [];
  const gh = (args, input) => {
    calls.push({ args, input });
    const a = args.join(" ");
    if (a.startsWith("api user")) return "maintainer";
    if (args[0] === "api" && args[1] === "-X" && args[2] === "POST") {
      const p = JSON.parse(input);
      const n = 100 + issues.length;
      issues.push({ number: n, html_url: `https://github.com/acme/app/issues/${n}`, title: p.title, body: p.body, labels: p.labels, type: dropType ? null : (p.type ?? null) });
      if (failCreate) throw new Error(failMessage);
      return JSON.stringify({ number: n, html_url: `https://github.com/acme/app/issues/${n}` });
    }
    if (args[1] === "graphql") {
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
    const r = fileRequest(DRAFT, { gh: refused.gh, config: STANDARD_CONFIG, repo: "acme/app", requestId: "e-1" });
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
