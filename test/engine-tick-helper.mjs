// Shared fixtures for the engine tick tests (workflow-engine-{tick,launch,queue,work-stops,quota,asks}.test.mjs).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { writeSnapshot } from "../workflow/lib/engine/snapshot.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { PLAN, planItem } from "./plan-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
export const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
export const config = { ...base, dispatch: { ...base.dispatch, provider: "claude", providers: [], roles: {}, capacity: { implementer: 1 } } };
export const report = (r) => "Done.\n\n```apm-report\n" + JSON.stringify({ v: 1, needs: null, summary: "ok", ...r }) + "\n```\n";
export const issue = (number, labels) => {
  const sz = labels.find((l) => /^Size:[SM]$/.test(l))?.split(":")[1];
  return { number, title: `Issue ${number}`, body: "", labels: labels.map((name) => ({ name })), items: [planItem(sz ? { plan: { ...PLAN, size: sz } } : {})], complete: true };
};

// An open PR with no labels (no PendingReview rule applies): the target a queued job names.
export const bare = (number, issueNo) => ({ number, title: `PR ${number}`, isDraft: false, author: { login: "bot" }, headRefName: `agent/issue-${issueNo}`, baseRefName: "main", isCrossRepository: false, headRefOid: "f".repeat(40), labels: [], comments: [], reviewItems: [], complete: true });
// The open decisions as [kind, target, option ids].
export const stalledDecisions = (dir) => decisions.openDecisions(dir).map((d) => [d.kind, d.target, d.options.map((o) => o.id).join(",")]);
// Give the engine a ConfigStore under its own temp home (removed after the test); returns the store.
export function attachStore(t, engine) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-home-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  engine.store = new ConfigStore({ root: engine.dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: path.join(home, "state") }, now: engine.now });
  return engine.store;
}
export function setup(t, { launcher = true, issues = [], prs = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-tick-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-06T10:00:00Z");
  const now = () => clock;
  const mem = memoryBackend();
  const built = [];
  const snapshot = { v: 1, repo: "acme/widgets", at: new Date(clock).toISOString(), defaultBranch: "main", issues, prs };
  writeSnapshot(dir, snapshot);
  const engine = {
    dir, state: filesState(dir), config, repo: "acme/widgets", now, backends: { memory: mem },
    launcher: launcher ? { backend: "memory", build: (job, d, run) => (built.push({ job, d, run: run.run }), { prompt: `work on ${job.issue}`, cwd: "/tmp/wt", title: "Fix it" }) } : null,
    github: { refresh: () => ({ ...snapshot, at: new Date(clock).toISOString() }) },
  };
  return { dir, mem, engine, built, advance: (ms) => (clock += ms), snapshot };
}
