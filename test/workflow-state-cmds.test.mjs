import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { blockedWorker } from "../workflow/lib/identity.mjs";
import { audit, issueState, labelsCheck, prLabel } from "../workflow/lib/ops.mjs";

// A fake gh holding one item's labels; setState behaves like the real one (add first, then drop the other states).
const fake = (labels) => {
  const have = new Set(labels);
  return {
    setState: (_n, states, to) => {
      if (to) have.add(to);
      for (const l of [...have]) if (states.includes(l) && l !== to) have.delete(l);
    },
    json: () => ({ labels: [...have].map((name) => ({ name })) }),
  };
};

test("issueState leaves exactly one state label and keeps the others", () => {
  assert.equal(issueState(fake(["Working", "bug", "Size:M"]), 70, "Blocked"), "bug, Size:M, Blocked");
  assert.throws(() => issueState(fake([]), 70, "Nope"), /Use one of/);
});

test("issueState Working refuses held work and a person's Blocked, and leaves the labels", () => {
  const person = { ...fake(["Blocked", "Size:M"]), issueItems: () => [{ body: "<!-- apm:blocked -->\nwait" }] };
  assert.throws(() => issueState(person, 70, "Working"), /Blocked by a person/);
  assert.equal(person.json().labels.map((l) => l.name).join(), "Blocked,Size:M");
  const held = fake(["Ready"]);
  assert.throws(() => issueState(held, 70, "Working", { held: "paused: stop" }), /is paused \(paused: stop\).*apm-flow work resume 70/);
  // A plain hold names hold release: work resume refuses a hold that is not a pause.
  assert.throws(() => issueState(held, 70, "Working", { held: "held: stall hold (decision d-1)" }), /is held \(held: stall hold \(decision d-1\)\).*apm-flow hold release 70/);
  assert.equal(held.json().labels.map((l) => l.name).join(), "Ready");
});

test("issueState Working still works for an engine's Blocked and an unblocked issue", () => {
  const engine = { ...fake(["Blocked"]), issueItems: () => [{ body: "<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\nx" }] };
  assert.equal(issueState(engine, 70, "Working"), "Working");
  assert.equal(issueState(fake(["Ready"]), 70, "Working"), "Working");
});

test("a PR can be labeled Blocked", () => {
  assert.equal(prLabel(fake(["PendingReview"]), 87, "Blocked", { labels: [] }), "Blocked");
});

test("issueState and prLabel refuse Blocked for worker sessions without mutating labels (#1351)", () => {
  const issue = fake(["Working", "Size:M"]);
  assert.throws(() => issueState(issue, 70, "Blocked", { worker: true }), /needs-user/);
  assert.equal(issue.json().labels.map((l) => l.name).join(), "Working,Size:M");
  assert.equal(issueState(issue, 70, "PendingReview", { worker: true }), "Size:M, PendingReview");

  const pr = fake(["Working"]);
  assert.throws(() => prLabel(pr, 87, "Blocked", { labels: [] }, { worker: true }), /needs-user/);
  assert.equal(pr.json().labels.map((l) => l.name).join(), "Working");
  assert.equal(prLabel(pr, 87, "PendingReview", { labels: [] }, { worker: true }), "PendingReview");
});

test("Blocked is refused for an engine run only; a person's agent session may set it (#1571)", () => {
  const runList = [{ backend: { agentId: "run-agent" } }];
  const person = { CLAUDECODE: "1" };
  const engine = { CLAUDECODE: "1", PASEO_AGENT_ID: "run-agent" };
  const issue = fake(["Working", "Size:M"]);
  assert.equal(issueState(issue, 70, "Blocked", { worker: blockedWorker(person, () => runList) }), "Size:M, Blocked");
  const pr = fake(["Working"]);
  assert.equal(prLabel(pr, 87, "Blocked", { labels: [] }, { worker: blockedWorker({ ...person, PASEO_AGENT_ID: "other" }, () => runList) }), "Blocked");

  const issue2 = fake(["Working", "Size:M"]);
  assert.throws(() => issueState(issue2, 70, "Blocked", { worker: blockedWorker(engine, () => runList) }), /needs-user/);
  assert.equal(issue2.json().labels.map((l) => l.name).join(), "Working,Size:M");
  const pr2 = fake(["Working"]);
  assert.throws(() => prLabel(pr2, 87, "Blocked", { labels: [] }, { worker: blockedWorker(engine, () => runList) }), /needs-user/);
  assert.equal(pr2.json().labels.map((l) => l.name).join(), "Working");
});

test("labelsCheck and audit report an open PR still Blocked while its issue is not", () => {
  const labels = ["Ready", "Working", "PendingReview", "Blocked"].map((name) => ({ name, group: "state", color: "ededed", description: "" }));
  const config = { branchPrefix: "agent/issue-", issueTypes: [], nativeStatus: false, labels };
  const makeGh = (issueLabels) => {
    const all = [
      { number: 70, state: "open", labels: issueLabels.map((name) => ({ name })), body: "" },
      { number: 87, state: "open", pull_request: { url: "https://example/87" }, labels: [{ name: "Blocked" }] },
      { number: 88, state: "open", pull_request: { url: "https://example/88" }, labels: [{ name: "Blocked" }] },
    ];
    return {
      list: (url) => (url.includes("/labels") ? labels : all),
      openIssues: () => all.filter((i) => !i.pull_request),
      openPrs: () => [
        { number: 87, headRefName: "agent/issue-70", isCrossRepository: false },
        { number: 88, headRefName: "agent/issue-70", isCrossRepository: true },
      ],
      issueItems: () => [{ body: "<!-- apm:blocked -->\n**Reason**" }],
    };
  };

  const stale = makeGh(["Ready"]);
  assert.deepEqual(labelsCheck(config, stale).problems, [
    "PR #87: Blocked while issue #70 is Ready (run apm-flow pr-label 87 <state>)",
  ]);
  assert.deepEqual(audit(config, stale, { dryRun: true }), [
    "labels: PR #87: Blocked while issue #70 is Ready (run apm-flow pr-label 87 <state>)",
  ]);

  const synced = makeGh(["Blocked"]);
  assert.deepEqual(labelsCheck(config, synced).problems, []);
  assert.deepEqual(audit(config, synced, { dryRun: true }), []);
});

test("audit: checklist ticks and native Status sync need --fix; without it they only report", () => {
  const labels = ["Ready", "Working", "PendingReview", "Blocked"].map((name) => ({ name, group: "state", color: "ededed", description: "" }));
  const patches = [];
  const makeGh = () => ({
    list: (url) => (url.includes("/labels") ? labels : [{ number: 70, state: "open", labels: [{ name: "Ready" }], body: "- [ ] #71", title: "Parent" }]),
    openIssues: () => [{ number: 70, state: "open", labels: [{ name: "Ready" }], body: "- [ ] #71", title: "Parent" }],
    openPrs: () => [],
    issueItems: () => [],
    json: () => ({ state: "closed" }),
    gh: (...args) => patches.push(args),
  });
  const withStatus = { branchPrefix: "agent/issue-", issueTypes: [], nativeStatus: true, labels };
  const plain = audit(withStatus, makeGh(), {});
  assert.ok(plain.some((l) => l.includes("checklist would tick; pass --fix")), plain.join("\n"));
  assert.ok(plain.some((l) => l.includes("native Status would sync; pass --fix")), plain.join("\n"));
  assert.equal(patches.length, 0, "plain audit writes nothing");
  const dry = audit(withStatus, makeGh(), { dryRun: true, fix: true });
  assert.ok(dry.some((l) => l.includes("checklist would tick; dry run")), dry.join("\n"));
  assert.equal(patches.length, 0, "--fix --dry-run writes nothing");
  const noStatus = { branchPrefix: "agent/issue-", issueTypes: [], nativeStatus: false, labels };
  const fixed = audit(noStatus, makeGh(), { fix: true });
  assert.ok(fixed.some((l) => l.includes("checklist ticked")), fixed.join("\n"));
  assert.equal(patches.length, 1, "one checklist PATCH");
  assert.deepEqual(patches[0].slice(0, 4), ["api", "-X", "PATCH", "repos/{owner}/{repo}/issues/70"]);
});

test("audit: a quota-only Blocked issue reports the restore without --fix and applies it with --fix", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-audit-restore-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const T0 = Date.parse("2026-12-06T10:00:00Z");
  const banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
  const rr = runs.createRun(dir, runs.newRun({ repo: "acme/widgets", issue: 70, role: "implementer", provider: "agy:gemini", run: "q1" }, T0), T0);
  runs.transition(dir, rr.run, "starting", {}, T0);
  runs.transition(dir, rr.run, "running", { backend: { kind: "memory", agentId: "q1" } }, T0);
  runs.transition(dir, rr.run, "ended", { result: { status: "failed", summary: banner } }, T0);
  runs.transition(dir, rr.run, "reported", {}, T0);
  runs.transition(dir, rr.run, "published", { delivery: { published: { published: true, state: "Blocked" } } }, T0);
  const labels = ["Ready", "Working", "PendingReview", "Blocked"].map((name) => ({ name, group: "state", color: "ededed", description: "" }));
  const config = { branchPrefix: "agent/issue-", issueTypes: [], nativeStatus: false, labels };
  const makeGh = () => {
    const have = new Set(["Blocked"]);
    return {
      setState: (_n, states, to) => {
        if (to) have.add(to);
        for (const l of [...have]) if (states.includes(l) && l !== to) have.delete(l);
      },
      labelsOf: () => [...have],
      list: (url) => (url.includes("/labels") ? labels : [{ number: 70, state: "open", labels: [{ name: "Blocked" }], body: "" }]),
      openIssues: () => [{ number: 70, state: "open", labels: [{ name: "Blocked" }], body: "" }],
      openPrs: () => [],
      issueItems: () => [{ body: "<!-- apm:blocked -->\n<!-- apm:engine-blocked -->" }],
      json: () => ({}),
      gh: () => {},
    };
  };
  const dry = makeGh();
  assert.deepEqual(audit(config, dry, { dir, dryRun: true, fix: true }), ["issue #70: quota-only Blocked (would restore to Working; dry run)"]);
  assert.deepEqual(dry.labelsOf(), ["Blocked"], "a dry run restores nothing");
  const plain = makeGh();
  assert.deepEqual(audit(config, plain, { dir }), ["issue #70: quota-only Blocked (would restore to Working; pass --fix)"]);
  assert.deepEqual(plain.labelsOf(), ["Blocked"], "plain audit restores nothing");
  const fixed = makeGh();
  assert.deepEqual(audit(config, fixed, { dir, fix: true }), ["issue #70: quota-only Blocked (restored to Working)"]);
  assert.deepEqual(fixed.labelsOf(), ["Working"]);
});

test("state export dumps every record kind of the state in one JSON document", async (t) => {
  const { exportState } = await import("../workflow/lib/engine/cli.mjs");
  const { SINGLE } = await import("../workflow/lib/engine/state/common.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-export-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  runs.createRun(dir, runs.newRun({ issue: 5, role: "planner", run: "e1" }, 1_000), 1_000);
  const out = JSON.parse(exportState(dir));
  for (const kind of ["runs", "events", "signals", "decisions", "bindings", "reviews", ...SINGLE]) assert.ok(kind in out, kind);
  assert.deepEqual(out.runs.map((r) => r.run), ["e1"]);
  assert.equal(out.events.length, 1);
});
