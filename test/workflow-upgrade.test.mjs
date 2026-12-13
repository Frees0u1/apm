// Upgrade on restart (docs/architecture-v3 section 18): loading the config removes the keys v3 dropped from the local
// profiles, and the first v3 tick upgrades the state directory once; the overseer's watch reports what changed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { ConfigStore, validateProfile } from "../workflow/lib/config/store.mjs";
import { upgradeProfiles } from "../workflow/lib/config/upgrade.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { readBinding } from "../workflow/lib/engine/implementers.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { appendEvent, readJson, writeJson } from "../workflow/lib/engine/store.mjs";
import { STATE_FILE, upgradeState } from "../workflow/lib/engine/upgrade.mjs";
import { computeWatch } from "../workflow/lib/engine/watch.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";

const T0 = Date.parse("2026-12-10T10:00:00Z");

function tmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-upgrade-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const V2_PROFILE = `dispatch:
  roles:
    implementer: claude
    lander: claude
  capacity:
    implementer: 1
    lander: 1
providers:
  claude:
    roles:
      verifier: light
      lander: light
quota:
  handoffAfter: 2h
permissions:
  agentCreation:
    requireApprovalFor: all
  rules:
    planner: &a1
      - match: command ls *
        decision: allow
    verifier: *a1
    lander: *a1
`;

test("loading the config removes the keys v3 dropped from the local profiles, with a backup and an event", (t) => {
  const dir = tmp(t);
  const env = { APM_CONFIG_HOME: path.join(dir, "config"), XDG_STATE_HOME: path.join(dir, "state") };
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env, now: () => T0 });
  fs.mkdirSync(store.profilesDir, { recursive: true });
  fs.writeFileSync(store.profileFile("old"), V2_PROFILE);
  fs.writeFileSync(store.permissionsFile, "grants:\n  - id: grant-a\n    role: lander\n    pattern: git merge *\n    by: alice\n  - id: grant-b\n    role: implementer\n    pattern: npm test\n    by: alice\n");
  assert.ok(validateProfile(YAML.parse(V2_PROFILE), "old").errors.length > 0);

  const out = upgradeProfiles(store, T0);
  const raw = YAML.parse(fs.readFileSync(store.profileFile("old"), "utf8"));
  assert.deepEqual(validateProfile(raw, "old"), { errors: [], warnings: [] });
  assert.equal(raw.dispatch.roles.implementer, "claude");
  assert.deepEqual(raw.permissions.rules.verifier, [{ match: "command ls *", decision: "allow" }]);
  assert.deepEqual(out.find((r) => r.file === store.profileFile("old")).removed.sort(), [
    "dispatch.capacity.lander", "dispatch.roles.lander", "permissions.agentCreation", "permissions.rules.lander", "providers.claude.roles.lander", "quota.handoffAfter",
  ]);
  assert.deepEqual(store.grants({ includeExpired: true }).map((g) => g.id), ["grant-b"]);
  assert.ok(fs.readdirSync(store.profilesDir).some((f) => f.startsWith("old.yml.bak-")), "a backup stays next to the profile");
  const events = fs.readFileSync(store.eventsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(events.filter((e) => e.type === "profile.upgrade").length, 2);

  // Idempotent: a clean profile is left alone.
  assert.deepEqual(upgradeProfiles(store, T0 + 1), []);
});

test("the first v3 tick binds a suspended implementer run, cancels unrouted lander runs and clears v2 leftovers, once", (t) => {
  const dir = tmp(t);
  const at = new Date(T0 - 86_400_000).toISOString();
  const mk = (id, fields) => runs.createRun(dir, { ...runs.newRun({ repo: "acme/widgets", provider: "claude", model: "sonnet", run: id, ...fields }, T0 - 86_400_000), ...fields.patch }, T0);
  mk("impl1", {
    role: "implementer", issue: 154,
    patch: {
      state: "suspended", thinking: "medium", worktreeKey: "issue-154", cwd: "/wt/agent-issue-154",
      backend: { kind: "paseo", agentId: "ag-154", cwd: "/wt/agent-issue-154" },
      suspension: { pool: "claude", retryAt: T0, failures: 4, autoResume: true, substate: "paused: profile-mismatch", profileMismatch: true, decisionId: "d-88" },
      queueReason: { substate: "paused: profile-mismatch", kind: "quota", pool: "claude" },
    },
  });
  // A routed lander run is history; an unrouted one is closed (cancelled when unfinished). newRun refuses the removed
  // role: write them raw.
  for (const [id, state, routed] of [["land1", "no_report", { at, next: "none" }], ["land2", "reported", null], ["land3", "lost", null]]) {
    writeJson(path.join(dir, "runs", `${id}.json`), { ...runs.newRun({ role: "verifier", run: id, pr: 260 }, T0 - 86_400_000), role: "lander", phase: "land", state, ...(routed ? { routed } : {}) });
  }
  fs.mkdirSync(path.join(dir, "decisions"), { recursive: true });
  writeJson(path.join(dir, "decisions", "d-88.json"), { v: 1, id: "d-88", seq: 88, kind: "profile-mismatch", status: "open", ref: { issue: 154 }, options: [] });
  writeJson(path.join(dir, "merge-lock.json"), { pr: 260, at });
  appendEvent(dir, { type: "profile.upgrade", file: "/p/muse-only.yml", removed: ["dispatch.roles.lander"] }, T0);

  const changes = upgradeState(dir, { now: T0 });
  const b = readBinding(filesState(dir), 154);
  assert.equal(b.agent.agentId, "ag-154");
  assert.equal(b.provider, "claude");
  assert.equal(b.worktree, "/wt/agent-issue-154");
  assert.equal(b.turn.run, "impl1");
  assert.equal(b.since, new Date(T0 - 86_400_000).toISOString());
  const impl = runs.readRun(dir, "impl1");
  assert.equal(impl.state, "suspended", "the run waits in place and resumes on quota");
  assert.equal(impl.suspension.profileMismatch, undefined);
  assert.equal(impl.suspension.pool, "claude");
  assert.deepEqual(runs.readRun(dir, "land1").routed, { at, next: "none" });
  assert.equal(runs.readRun(dir, "land2").state, "cancelled");
  assert.equal(runs.readRun(dir, "land3").state, "lost");
  assert.equal(runs.readRun(dir, "land3").routed.by, "upgrade");
  assert.equal(decisions.readDecision(dir, "d-88").status, "dismissed");
  assert.equal(fs.existsSync(path.join(dir, "merge-lock.json")), false);
  assert.equal(readJson(path.join(dir, STATE_FILE)).v, 3);
  assert.ok(changes.some((c) => c.includes("muse-only.yml: removed dispatch.roles.lander")));

  // The overseer's watch carries the report for a day.
  const facts = computeWatch({ dir, state: filesState(dir), config: { dispatch: {} }, now: () => T0 }, null, T0).filter((f) => f.kind === "upgraded");
  assert.equal(facts.length, 1);
  assert.match(facts[0].text, /bound #154 to run impl1/);

  // Once: a second tick changes nothing.
  assert.equal(upgradeState(dir, { now: T0 + 1 }), null);
});

test("a fresh state directory upgrades silently", (t) => {
  const dir = tmp(t);
  assert.deepEqual(upgradeState(dir, { now: T0 }), []);
  assert.deepEqual(computeWatch({ dir, state: filesState(dir), config: { dispatch: {} }, now: () => T0 }, null, T0).filter((f) => f.kind === "upgraded"), []);
});
