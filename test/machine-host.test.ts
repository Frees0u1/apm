// Pure view-model helpers for the Machine page Host section (client/machine-host.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { cliText, engineSummaryText, hostWarnings, pluginText, repoTickRows } from "../client/machine-host.ts";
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
