// Per-provider quota.providers.<p>.startWorkPercent and weeklyAskPercent.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { validateValue } from "../shared/config-schema.mjs";
import { KIT_ROOT, parseConfig, validateConfig } from "../workflow/lib/config.mjs";
import { backlogBudget, quotaSettingsFor, quotaThresholdsFor, usageProviderStatus, weeklyQuotaAsks } from "../workflow/lib/engine/quota.mjs";
import { issue, setup } from "./engine-tick-helper.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const base = parseConfig(template.replace("[octocat]", "[alice]")).config;
const withQuota = (quota) => ({ ...base, quota: { enabled: true, pausePercent: 90, startWorkPercent: null, weeklyAskPercent: 98, providers: {}, ...quota } });

test("quotaSettingsFor: pool, then base provider, then the global value; an explicit null stops the lookup", () => {
  const cfg = withQuota({
    startWorkPercent: 70,
    weeklyAskPercent: 95,
    providers: { codex: { startWorkPercent: 50, weeklyAskPercent: 80 }, agy: { startWorkPercent: 60 }, "agy:gemini": { startWorkPercent: null } },
  });
  assert.deepEqual(pick(quotaSettingsFor(cfg, "claude")), { startWorkPercent: 70, weeklyAskPercent: 95 }, "no per-provider keys: global");
  assert.deepEqual(pick(quotaSettingsFor(cfg, "codex")), { startWorkPercent: 50, weeklyAskPercent: 80 });
  assert.deepEqual(pick(quotaSettingsFor(cfg, "agy:claude-gpt")), { startWorkPercent: 60, weeklyAskPercent: 95 }, "a pool inherits the base value");
  assert.deepEqual(pick(quotaSettingsFor(cfg, "agy:gemini")), { startWorkPercent: null, weeklyAskPercent: 95 }, "a pool null means the general threshold");
  assert.deepEqual(pick(quotaSettingsFor(base, "claude")), { startWorkPercent: null, weeklyAskPercent: 98 }, "defaults");
});
const pick = (s) => ({ startWorkPercent: s.startWorkPercent, weeklyAskPercent: s.weeklyAskPercent });

// The board's provider card (docs/design.md 14.6): the values of quotaSettingsFor and the layer that gives each one.
test("quotaThresholdsFor: pool, base, global or kit value, and an override on the key that gives it (#2681)", () => {
  const cfg = withQuota({ pausePercent: 85, providers: { agy: { pausePercent: 70, weeklyAskPercent: 90 }, "agy:gemini": { pausePercent: 60 }, codex: { weeklyAskPercent: 50 } } });
  const until = "2026-12-31T18:00:00Z";
  Object.defineProperty(cfg, "v2", { value: { quotaSources: {
    "quota.pausePercent": { layer: "settings", until: null },
    "quota.providers.agy.pausePercent": { layer: "settings", until: null },
    "quota.providers.agy.weeklyAskPercent": { layer: "settings", until: null },
    "quota.providers.agy:gemini.pausePercent": { layer: "settings", until: null },
    "quota.providers.codex.weeklyAskPercent": { layer: "runtime", until },
  } }, enumerable: false });
  const of = (t) => { const r = quotaThresholdsFor(cfg, t); return [r.pausePercent, r.source.pausePercent, r.weeklyAskPercent, r.source.weeklyAskPercent]; };
  assert.deepEqual(of("agy:gemini"), [60, { kind: "own" }, 90, { kind: "base", key: "agy" }], "a pool: its own key, then its base key");
  assert.deepEqual(of("agy"), [70, { kind: "own" }, 90, { kind: "own" }]);
  assert.deepEqual(of("claude"), [85, { kind: "global" }, 98, { kind: "kit" }], "no file sets quota.weeklyAskPercent: the kit default");
  assert.deepEqual(of("codex"), [85, { kind: "global" }, 50, { kind: "override", until }], "a runtime override on the key that gives the value");
  for (const t of ["agy:gemini", "agy", "claude", "codex"]) {
    const { enabled, pausePercent, weeklyAskPercent } = quotaSettingsFor(cfg, t);
    assert.deepEqual(Object.values(quotaThresholdsFor(cfg, t)).slice(0, 3), [enabled, pausePercent, weeklyAskPercent], t);
  }
});

const NOW = Date.parse("2026-12-06T12:00:00Z");
const usage = (provider, used) => ({ v: 1, at: new Date(NOW).toISOString(), providers: { [provider]: { status: "available", fetchedAt: new Date(NOW - 60_000).toISOString(), windows: [{ id: "five_hour", label: "5h", usedPct: used, resetsAt: "2026-12-06T15:00:00Z" }], error: null } } });

// The readings use the values of the top3 profile for codex: startWorkPercent 75 and weeklyAskPercent 30. The global
// keys are looser (start work 90, weekly ask 98), so only the per-provider value can refuse or open.
test("admission and Backlog use the per-provider startWorkPercent, and lift by themselves when the reading drops", () => {
  const cfg = withQuota({ startWorkPercent: 90, providers: { claude: { startWorkPercent: 75 } } });
  const backlogOn = (c) => ({ ...c, dispatch: { ...c.dispatch, backlog: { ...c.dispatch.backlog, enabled: true, quotaPercent: 95 } } });
  const high = usage("claude", 80);
  const low = usage("claude", 60);
  assert.equal(usageProviderStatus(cfg, high, NOW)("claude", { startWork: true }).available, false, "80% is over the provider's 75%");
  assert.equal(usageProviderStatus(cfg, high, NOW)("claude").available, true, "running work keeps the pause limit");
  assert.equal(backlogBudget(backlogOn(cfg), high, NOW).ok, false);
  assert.equal(usageProviderStatus(cfg, low, NOW)("claude", { startWork: true }).available, true, "the same config admits again at 60%");
  assert.equal(backlogBudget(backlogOn(cfg), low, NOW).ok, true);
  const noOverride = { ...cfg, quota: { ...cfg.quota, providers: {} } };
  assert.equal(usageProviderStatus(noOverride, high, NOW)("claude", { startWork: true }).available, true, "the global 90% admits 80%");
  assert.equal(backlogBudget(backlogOn(noOverride), high, NOW).ok, true);
});

test("weeklyQuotaAsks opens the ask at the per-provider weeklyAskPercent", (t) => {
  const { engine } = setup(t, { issues: [issue(1, ["Ready"])] });
  const now = engine.now();
  const resetsAt = new Date(now + 3 * 24 * 3600_000).toISOString();
  const weekly = (used) => ({ v: 1, at: new Date(now).toISOString(), providers: { claude: { status: "ok", fetchedAt: new Date(now).toISOString(), windows: [{ id: "7d", label: "Weekly", usedPct: used, resetsAt }] } } });
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: {} } };
  assert.deepEqual(weeklyQuotaAsks(engine, weekly(40), now), [], "40% is under the global 98%");
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: { claude: { weeklyAskPercent: 30 } } } };
  assert.deepEqual(weeklyQuotaAsks(engine, weekly(20), now), [], "20% is under the provider's 30%: no ask");
  assert.equal(weeklyQuotaAsks(engine, weekly(40), now).length, 1, "40% is over the provider's 30%");
});

test("the schema and the validator accept the per-provider keys and refuse out-of-range values by name", () => {
  const ok = validateValue({ quota: { providers: { codex: { startWorkPercent: 50, weeklyAskPercent: 90 }, claude: { startWorkPercent: null } } } });
  assert.deepEqual(ok, { errors: [], warnings: [] });
  const bad = validateValue({ quota: { providers: { codex: { startWorkPercent: 0, weeklyAskPercent: 101 } } } });
  assert.ok(bad.errors.some((e) => e.startsWith("quota.providers.codex.startWorkPercent")), bad.errors.join());
  assert.ok(bad.errors.some((e) => e.startsWith("quota.providers.codex.weeklyAskPercent")), bad.errors.join());
  const raw = YAML.parse(template.replace("[octocat]", "[alice]"));
  const check = (pq) => validateConfig({ ...raw, quota: { ...raw.quota, providers: { claude: pq } } }).errors;
  assert.deepEqual(check({ startWorkPercent: 60, weeklyAskPercent: 90 }), []);
  assert.deepEqual(check({ startWorkPercent: null }), []);
  assert.ok(check({ startWorkPercent: 0 }).some((e) => e.startsWith("quota.providers.claude.startWorkPercent")));
  assert.ok(check({ weeklyAskPercent: 120 }).some((e) => e.startsWith("quota.providers.claude.weeklyAskPercent")));
});
