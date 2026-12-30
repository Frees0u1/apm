// Pure view-model helpers for the Machine page Host section (client/machine-host.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { cliText, engineSummaryText, hostWarnings, pluginText, repoTickRows, warningStyle, warningText } from "../client/machine-host.ts";
import { t } from "../client/i18n/index.ts";

const versions = (over = {}) => ({ pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5", pluginDrift: false, ...over });

test("plugin text names the drift, cli text passes through null (#2634)", () => {
  assert.equal(pluginText(versions(), t), "0.7.5");
  assert.equal(pluginText(versions({ pluginRunning: "0.7.4", pluginOnDisk: "0.7.5", pluginDrift: true }), t), "Running 0.7.4, on disk 0.7.5");
  assert.equal(cliText(versions()), "0.7.5");
  assert.equal(cliText(versions({ cli: null })), null);
});

test("engine summary counts running, stale, errors, and missing checkouts (#2634)", () => {
  const engines = {
    repos: [
      { repo: "a/1", checkout: "/s", running: true, lastTick: 1, error: null, stale: false, alerts: [] },
      { repo: "a/2", checkout: null, running: false, lastTick: null, error: "boom", stale: true, alerts: [] },
    ],
    summary: { total: 2, running: 1, healthy: 0, stale: 1, error: 1, noCheckout: 1 },
  };
  assert.match(engineSummaryText(engines, t), /1 of 2 running/);
  assert.deepEqual(repoTickRows(engines).map((r) => r.repo), ["a/1", "a/2"]);
});

test("host warnings pass the feed items through once per machine (#2634)", () => {
  const health = { items: [{ id: "slow-tick", kind: "slow-tick", repos: ["a/1", "a/2"] }] } as never;
  assert.deepEqual(hostWarnings(health).map((i) => i.id), ["slow-tick"]);
});

test("zero repositories: tick rows are empty and the summary formats total 0 (#2634)", () => {
  const engines = { repos: [], summary: { total: 0, running: 0, healthy: 0, stale: 0, error: 0, noCheckout: 0 } };
  assert.deepEqual(repoTickRows(engines), []);
  assert.equal(engineSummaryText(engines, t), "0 of 0 running, 0 stale, 0 errors, 0 without checkout");
});

test("warning style maps severity to frame color and icon", () => {
  assert.deepEqual(warningStyle("error"), { color: "statusDanger", icon: "AlertCircle" });
  assert.deepEqual(warningStyle("warn"), { color: "statusWarning", icon: "TriangleAlert" });
});

const warnFeed = (health: Record<string, unknown>) => ({
  versions: { pluginRunning: "0.7.4", pluginOnDisk: "0.7.5", cli: "0.7.5", pluginDrift: true },
  health: { hostThrottle: null, hostFseventsd: null, ...health },
}) as never;

const warnItem = (over: Record<string, unknown>) => ({
  id: "w",
  kind: "plugin-drift",
  severity: "warn",
  actionable: true,
  title: "raw title",
  detail: "raw detail",
  fix: null,
  command: null,
  msg: null,
  repos: [],
  ...over,
}) as never;

test("warning text renders machine signals from translated keys", () => {
  const feed = warnFeed({
    hostFseventsd: { at: "2026-12-30T10:00:00.000Z", rssMB: 9420, limitMB: 1024 },
    hostThrottle: { at: "2026-12-30T10:00:00.000Z", cpuPercent: 78, limit: 85 },
  });
  assert.deepEqual(warningText(warnItem({ kind: "plugin-drift" }), feed, t), { title: "Plugin version drift", detail: "Running 0.7.4, on disk 0.7.5" });
  assert.deepEqual(warningText(warnItem({ kind: "host-fseventsd" }), feed, t), { title: "File events are slow", detail: "fseventsd uses 9420 MB of memory (limit 1024 MB)" });
  assert.deepEqual(warningText(warnItem({ kind: "host-throttle" }), feed, t), { title: "Host CPU throttled", detail: "CPU 78% busy (limit 85%)" });
  assert.deepEqual(warningText(warnItem({ kind: "stale-ticks", repos: ["a/1"] }), feed, t), { title: "Stale engine ticks", detail: "1 repository has not ticked recently" });
  assert.deepEqual(warningText(warnItem({ kind: "stale-ticks", repos: ["a/1", "a/2"] }), feed, t), { title: "Stale engine ticks", detail: "2 repositories have not ticked recently" });
  assert.deepEqual(warningText(warnItem({ kind: "engine-error", severity: "error" }), feed, t), { title: "Engine error", detail: "raw detail" });
});

test("warning text resolves the slow-tick wire message and falls back to server text", () => {
  const feed = warnFeed({});
  assert.deepEqual(
    warningText(warnItem({ kind: "slow-tick", detail: "last tick took 41 s", msg: { key: "kit.panel.status.header.slowTick", vars: { seconds: 41, limit: 30 } } }), feed, t),
    { title: "Slow engine ticks", detail: "last tick took 41 s (limit 30 s)" },
  );
  assert.deepEqual(
    warningText(warnItem({ kind: "slow-tick", detail: "last tick took 41 s", msg: null }), feed, t),
    { title: "Slow engine ticks", detail: "last tick took 41 s" },
  );
});

test("warning text keeps preflight title and detail raw", () => {
  const feed = warnFeed({});
  assert.deepEqual(
    warningText(warnItem({ kind: "preflight", severity: "error", title: "engine.version", detail: "Running 0.7.4, on disk 0.7.5" }), feed, t),
    { title: "engine.version", detail: "Running 0.7.4, on disk 0.7.5" },
  );
});
