import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateIntakeDraft, verifyIntakeIssue } from "../shared/intake.mjs";
import { checkRequest, extractDependencies, formatCheck, formatVerify, verifyRequest } from "../workflow/lib/request.mjs";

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
