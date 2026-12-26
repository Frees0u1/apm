// Engine health alerts: one rule, engineAlerts, read by apm-flow status, engine status, the panel and doctor.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigStore } from "../workflow/lib/config/store.mjs";
import { kitDefaults } from "../shared/config-schema.mjs";
import { formatEngineStatus } from "../workflow/lib/engine/cli.mjs";
import { buildHealth } from "../workflow/lib/engine/control.mjs";
import { panelState } from "../workflow/lib/engine/panel.mjs";
import { engineAlerts } from "../workflow/lib/engine/tick.mjs";
import { engineCheck } from "../workflow/lib/preflight.mjs";

const NOW = Date.parse("2026-12-19T10:00:00Z");
const fresh = new Date(NOW - 10_000).toISOString();
const health = (over = {}) => ({ v: 1, host: "mira", lastTick: fresh, durationMs: 900, error: null, runs: {}, snapshotAt: null, intervalSeconds: 30, ...over });

function scratch(t, h) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-alerts-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  if (h) fs.writeFileSync(path.join(dir, "engine.json"), JSON.stringify(h));
  return dir;
}

test("engineAlerts: slow tick, stale heartbeat, fast tick, no health", () => {
  assert.deepEqual(engineAlerts(null, NOW), []);
  assert.deepEqual(engineAlerts(health(), NOW), []);
  assert.deepEqual(engineAlerts(health({ durationMs: 41_000, slowTickSeconds: 30 }), NOW), [{ kind: "slow-tick", text: "last tick took 41 s (limit 30 s)", msg: { key: "kit.panel.status.header.slowTick", vars: { seconds: 41, limit: 30 } } }]);
  // At the limit is not slow.
  assert.deepEqual(engineAlerts(health({ durationMs: 60_000 }), NOW), []);
  const stale = engineAlerts(health({ lastTick: new Date(NOW - 200_000).toISOString() }), NOW);
  assert.deepEqual(stale.map((a) => a.kind), ["stale"]);
  assert.match(stale[0].text, /^stale: no tick for three intervals since /);
});

test("engineAlerts: a minimum gap longer than the interval sets the stale limit, a shorter one does not", () => {
  const at = (s) => new Date(NOW - s * 1000).toISOString();
  // interval 5, gap 10 (the default): 20 s after the last tick is normal, and 31 s is stale (three gaps are 30 s).
  assert.deepEqual(engineAlerts(health({ intervalSeconds: 5, minTickGapSeconds: 10, lastTick: at(20) }), NOW), []);
  assert.deepEqual(engineAlerts(health({ intervalSeconds: 5, minTickGapSeconds: 10, lastTick: at(31) }), NOW).map((a) => a.kind), ["stale"]);
  // interval 30, gap 120: 300 s is normal.
  assert.deepEqual(engineAlerts(health({ intervalSeconds: 30, minTickGapSeconds: 120, lastTick: at(300) }), NOW), []);
  // A gap below the interval changes nothing: 91 s is stale at interval 30.
  assert.deepEqual(engineAlerts(health({ intervalSeconds: 30, minTickGapSeconds: 10, lastTick: at(91) }), NOW).map((a) => a.kind), ["stale"]);
});

test("engineAlerts: an engine.json without slowTickSeconds uses the default of 60 s", () => {
  assert.equal(engineAlerts(health({ durationMs: 59_000 }), NOW).length, 0);
  assert.match(engineAlerts(health({ durationMs: 61_000 }), NOW)[0].text, /\(limit 60 s\)/);
});

test("config and health: engine.slowTickSeconds defaults to 60 and buildHealth records it", () => {
  assert.equal(kitDefaults().engine.slowTickSeconds, 60);
  const base = { host: "h", ended: 2000, started: 1000, errors: [], runs: {}, snapshotAt: null, intervalSeconds: 30 };
  assert.equal(buildHealth({ ...base, slowTickSeconds: 45 }).slowTickSeconds, 45);
  assert.equal("slowTickSeconds" in buildHealth(base), false);
});

test("config and health: engine.minTickGapSeconds defaults to 10 and buildHealth records it (#2021)", () => {
  assert.equal(kitDefaults().engine.minTickGapSeconds, 10);
  const base = { host: "h", ended: 2000, started: 1000, errors: [], runs: {}, snapshotAt: null, intervalSeconds: 30 };
  assert.equal(buildHealth({ ...base, minTickGapSeconds: 0 }).minTickGapSeconds, 0);
  assert.equal("minTickGapSeconds" in buildHealth(base), false);
});

test("doctor: the engine check warns on a slow last tick and is ok on a fast one", (t) => {
  const slow = engineCheck(scratch(t, health({ durationMs: 41_000, slowTickSeconds: 30 })), NOW);
  assert.deepEqual([slow.ok, slow.level], [false, "warn"]);
  assert.match(slow.detail, /last tick took 41 s \(limit 30 s\)/);
  assert.match(slow.fix, /engine\.slowTickSeconds/);
  assert.equal(engineCheck(scratch(t, health()), NOW).ok, true);
});

test("engine status text names a slow tick and a stale heartbeat", (t) => {
  const slow = formatEngineStatus(scratch(t, health({ durationMs: 61_000 })), [], NOW, { currentVersion: "0.7.1" });
  assert.match(slow, /Engine\s+last tick .* \(61000 ms\) · last tick took 61 s \(limit 60 s\)/);
  const stale = formatEngineStatus(scratch(t, health({ lastTick: new Date(NOW - 200_000).toISOString() })), [], NOW, { currentVersion: "0.7.1" });
  assert.match(stale, /stale: no tick for three intervals since/);
  assert.doesNotMatch(formatEngineStatus(scratch(t, health()), [], NOW, { currentVersion: "0.7.1" }), /took|stale/);
});

test("panel: alerts carry the slow-tick and stale alerts", (t) => {
  const dir = scratch(t);
  const home = scratch(t);
  const store = new ConfigStore({ root: dir, slug: "acme/widgets", env: { APM_CONFIG_HOME: home, XDG_STATE_HOME: home, HOME: "/nonexistent" }, now: () => NOW });
  const config = { ...kitDefaults(), root: dir };
  fs.writeFileSync(path.join(dir, "engine.json"), JSON.stringify(health({ durationMs: 61_000 })));
  assert.deepEqual(panelState({ config, dir, store, now: NOW }).alerts.map((a) => a.kind), ["slow-tick"]);
  fs.writeFileSync(path.join(dir, "engine.json"), JSON.stringify(health({ lastTick: new Date(NOW - 200_000).toISOString() })));
  assert.deepEqual(panelState({ config, dir, store, now: NOW }).alerts.map((a) => a.kind), ["stale"]);
});

test("status: summarize and formatSummary carry the alerts only when the caller passes them", async () => {
  const { formatSummary, summarize } = await import("../workflow/lib/status.mjs");
  const scanned = { prs: [], blocked: [], unanswered: [], ready: [], waiting: [] };
  assert.equal("engine" in summarize(scanned), false);
  assert.doesNotMatch(formatSummary(summarize(scanned, { engineAlerts: [] })), /^Engine/m);
  const alerts = engineAlerts(health({ durationMs: 61_000 }), NOW);
  const sum = summarize(scanned, { engineAlerts: alerts });
  assert.deepEqual(sum.engine.alerts, alerts);
  assert.match(formatSummary(sum), /^Engine\s+last tick took 61 s \(limit 60 s\)$/m);
  const stale = summarize(scanned, { engineAlerts: engineAlerts(health({ lastTick: new Date(NOW - 200_000).toISOString() }), NOW) });
  assert.match(formatSummary(stale), /^Engine\s+stale: no tick for three intervals/m);
});
