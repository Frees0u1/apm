// The supervisor was called the overseer before: the names the code still reads from old data, and the
// supervisor.provider config check.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KIT_ROOT, overlay, parseConfig, validateConfig } from "../workflow/lib/config.mjs";
import { authorizedMaintainer } from "../workflow/lib/engine/asks.mjs";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { briefSupervisor } from "../workflow/lib/engine/supervisor-agent.mjs";
import { memoryBackend } from "../workflow/lib/engine/backends/memory.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { setMode } from "../workflow/lib/supervisor-mode.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const T0 = Date.parse("2026-12-06T10:00:00Z");

test("a stored decision with notifyOverseer: false is not briefed and is shown as not for the supervisor", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-sup-legacy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  setMode(dir, "autopilot", { by: "alice", now: T0, authorize: true });
  const d = decisions.requestDecision(dir, {
    kind: "stalled", key: "run:r1:lost", target: "run:r1:lost", ref: { issue: 12 }, question: "Stuck?",
    options: [{ id: "retry", label: "Retry", effect: "runs again" }, { id: "hold", label: "Hold", effect: "holds" }],
  }, T0).decision;
  const stored = decisions.readDecision(dir, d.id);
  const legacy = { ...stored, notifyOverseer: false };
  delete legacy.notifySupervisor;
  filesState(dir).decisions.put(legacy);

  const config = { ...base, root: dir };
  const panel = panelState({ config, dir, now: T0 });
  assert.equal(panel.decisions[0].notifySupervisor, false);

  const mem = memoryBackend();
  const engine = { dir, config, repo: "acme/widgets", now: () => T0, backends: { memory: mem }, launcher: { backend: "memory" } };
  await briefSupervisor(engine);
  assert.equal(decisions.readDecision(dir, d.id).briefed, undefined, "not briefed to the supervisor");
});

test("an answer by overseer:<id> is still an agent's answer, never a maintainer's", () => {
  const engine = { config: { maintainers: [] } };
  assert.equal(authorizedMaintainer(engine, { by: "overseer:abcd1234" }), false);
  assert.equal(authorizedMaintainer(engine, { by: "supervisor:abcd1234" }), false);
  assert.equal(authorizedMaintainer(engine, { by: "alice" }), true);
});

test("config: an unknown supervisor.provider is reported", () => {
  assert.deepEqual(validateConfig(overlay(base, { supervisor: { provider: "claude" } })).errors, []);
  const errors = validateConfig(overlay(base, { supervisor: { provider: "nosuch" } })).errors;
  assert.ok(errors.some((e) => /supervisor\.provider: "nosuch" needs providers\.nosuch/.test(e)), errors.join("; "));
});
