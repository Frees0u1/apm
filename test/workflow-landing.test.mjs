// Landing in v2 (05 section 5.4, acceptance A10): a lander's `done` becomes one `merged` event and signal, the issue's
// ended agents are archived, and nothing waits for other runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { ghMergedFacts, MERGE_CHECKS, pendingLandings, recordLandings } from "../workflow/lib/engine/landing.mjs";
import { createRun, newRun, readRun, transition } from "../workflow/lib/engine/runs.mjs";
import { allSignals } from "../workflow/lib/engine/signals.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { readEvents } from "../workflow/lib/engine/store.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = parseConfig(template.replace("[octocat]", "[alice]")).config;
const report = (r) => "Merged.\n\n```apm-report\n" + JSON.stringify({ v: 1, needs: null, summary: "merged and cleaned up", ...r }) + "\n```\n";

function setup(t, facts = { merged: true, sha: "abc123def456", base: "main", files: ["bin/apm-flow.mjs"] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-landing-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const mem = memoryBackend();
  const asked = [];
  writeSnapshot(dir, { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues: [], prs: [] });
  const engine = {
    dir, config, repo: "acme/widgets", now: () => clock, backends: { memory: mem }, launcher: null, github: null,
    mergedFacts: (pr) => (asked.push(pr), facts),
  };
  // A run on the memory backend in state `running`.
  const start = (role, ref) => {
    const r = newRun({ repo: "acme/widgets", ...ref, role, provider: "claude", backend: { kind: "memory" } }, clock);
    createRun(dir, r, clock);
    transition(dir, r.run, "starting", {}, clock);
    const handle = mem.create({ run: r.run, labels: { "apm.repo": "acme/widgets", "apm.run": r.run }, idempotencyKey: r.run, worktreeKey: ref.issue ? `issue-${ref.issue}` : null });
    transition(dir, r.run, "running", { backend: handle }, clock);
    return r.run;
  };
  return { dir, mem, engine, asked, start, advance: (ms) => (clock += ms) };
}

test("landing: a lander's done records one merged event and signal, and archives the issue's ended agents (A10)", async (t) => {
  const { dir, mem, engine, asked, start } = setup(t);
  const impl = start("implementer", { issue: 98, pr: 163 });
  mem.finish(impl, report({ role: "implementer", issue: 98, pr: 163, status: "awaiting-approval", next: "verify" }));
  const lander = start("lander", { issue: 98, pr: 163 });
  // Another issue's implementer is still running (waiting for CI): the landing never waits for it.
  const other = start("implementer", { issue: 99 });
  mem.finish(lander, report({ role: "lander", issue: 98, pr: 163, status: "done", next: "none" }));
  const r = await tick(engine);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(asked, [163]);
  assert.equal(r.merged.length, 1);
  const events = readEvents(dir, { kind: "merged" });
  assert.equal(events.length, 1);
  const { at, kind, ...event } = events[0];
  assert.deepEqual(event, { repo: "acme/widgets", pr: 163, issue: 98, base: "main", sha: "abc123def456", files: ["bin/apm-flow.mjs"] });
  const sig = allSignals(dir).find((s) => s.kind === "merged");
  assert.equal(sig.key, "merged:pr-163");
  assert.match(sig.text, /PR #163 \(#98\) merged into main at abc123def456/);
  // The issue's ended agents are archived; the other issue's live run is untouched.
  assert.equal(mem.byRun(impl).archived, true);
  assert.equal(mem.byRun(lander).archived, true);
  assert.equal(mem.byRun(other).archived, false);
  // The issue's workspace goes with its agents; the other issue's workspace is not touched.
  assert.deepEqual(mem.archivedWorkspaces, ["ws-issue-98"]);
  assert.equal(readRun(dir, other).state, "running");
  assert.ok(readRun(dir, lander).merged.sha);
  // Handled once: the next tick asks GitHub nothing and records nothing.
  const again = await tick(engine);
  assert.deepEqual(again.merged, []);
  assert.deepEqual(asked, [163]);
  assert.equal(readEvents(dir, { kind: "merged" }).length, 1);
});

test("landing: done without a merge on GitHub is a signal, not an event; a missing facts source waits", async (t) => {
  const { dir, mem, engine, start } = setup(t, { merged: false, sha: null, base: "main", files: [] });
  const lander = start("lander", { issue: 7, pr: 70 });
  mem.finish(lander, report({ role: "lander", issue: 7, pr: 70, status: "done", next: "none" }));
  // GitHub may lag behind the report (merge queue, auto-merge): the first ticks look again without a signal.
  for (let i = 1; i < MERGE_CHECKS; i++) {
    assert.deepEqual((await tick(engine)).merged, [{ run: lander, pr: 70, merged: false, retry: true }]);
    assert.ok(!allSignals(dir).some((s) => s.key === `run:${lander}:not-merged`));
  }
  const r = await tick(engine);
  assert.deepEqual(r.merged, [{ run: lander, pr: 70, merged: false }]);
  assert.equal(readEvents(dir, { kind: "merged" }).length, 0);
  assert.ok(allSignals(dir).some((s) => s.key === `run:${lander}:not-merged`));
  assert.deepEqual((await tick(engine)).merged, []);
  // Without a source of facts the landing stays pending for a later tick.
  const b = setup(t);
  const l2 = b.start("lander", { issue: 8, pr: 80 });
  b.mem.finish(l2, report({ role: "lander", issue: 8, pr: 80, status: "done", next: "none" }));
  b.engine.mergedFacts = null;
  await tick(b.engine);
  assert.equal(pendingLandings([readRun(b.dir, l2)]).length, 1);
});

test("landing: the facts come from gh pr view", () => {
  const calls = [];
  const gh = { json: (...args) => (calls.push(args), { state: "MERGED", mergeCommit: { oid: "f00" }, baseRefName: "main", files: [{ path: "a" }, { path: "b" }] }) };
  assert.deepEqual(ghMergedFacts(gh)(5), { merged: true, sha: "f00", base: "main", files: ["a", "b"] });
  assert.deepEqual(calls[0], ["pr", "view", "5", "--json", "state,mergeCommit,baseRefName,files,changedFiles"]);
});

test("landing: a PR with more files than gh pr view returns lists them from the paginated API", () => {
  const many = Array.from({ length: 150 }, (_, i) => `f${i}`);
  const calls = [];
  const gh = {
    json: (...args) => {
      calls.push(args);
      if (args[0] === "pr") return { state: "MERGED", mergeCommit: { oid: "f00" }, baseRefName: "main", changedFiles: 150, files: many.slice(0, 100).map((path) => ({ path })) };
      return [many.slice(0, 100).map((filename) => ({ filename })), many.slice(100).map((filename) => ({ filename }))];
    },
  };
  assert.deepEqual(ghMergedFacts(gh)(5).files, many);
  assert.deepEqual(calls[1], ["api", "repos/{owner}/{repo}/pulls/5/files?per_page=100", "--paginate", "--slurp"]);
});
