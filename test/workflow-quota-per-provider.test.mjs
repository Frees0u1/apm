// Per-provider quota.providers.<p>.startWorkPercent and weeklyAskPercent.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { validateValue } from "../shared/config-schema.mjs";
import { KIT_ROOT, parseConfig, validateConfig } from "../workflow/lib/config.mjs";
import { backlogBudget, quotaSettingsFor, usageProviderStatus, weeklyQuotaAsks } from "../workflow/lib/engine/quota.mjs";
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

const NOW = Date.parse("2026-12-06T12:00:00Z");
const usage = (provider, used) => ({ v: 1, at: new Date(NOW).toISOString(), providers: { [provider]: { status: "available", fetchedAt: new Date(NOW - 60_000).toISOString(), windows: [{ id: "five_hour", label: "5h", usedPct: used, resetsAt: "2026-12-06T15:00:00Z" }], error: null } } });

test("admission and Backlog use the per-provider startWorkPercent; other providers keep the global one", () => {
  const cfg = withQuota({ startWorkPercent: 80, providers: { claude: { startWorkPercent: 40 } } });
  const status = usageProviderStatus(cfg, usage("claude", 50), NOW);
  assert.equal(status("claude", { startWork: true }).available, false, "50% is over the provider's 40%");
  assert.equal(status("claude").available, true, "running work keeps the pause limit");
  const global = usageProviderStatus(withQuota({ startWorkPercent: 80 }), usage("claude", 50), NOW);
  assert.equal(global("claude", { startWork: true }).available, true, "the global 80% admits 50%");
  assert.equal(backlogBudget({ ...cfg, dispatch: { ...cfg.dispatch, backlog: { ...cfg.dispatch.backlog, enabled: true } } }, usage("claude", 50), NOW).ok, false);
  assert.equal(backlogBudget({ ...cfg, quota: { ...cfg.quota, providers: {} }, dispatch: { ...cfg.dispatch, backlog: { ...cfg.dispatch.backlog, enabled: true } } }, usage("claude", 50), NOW).ok, true);
});

test("weeklyQuotaAsks opens the ask at the per-provider weeklyAskPercent", (t) => {
  const { engine } = setup(t, { issues: [issue(1, ["Ready"])] });
  const now = engine.now();
  const resetsAt = new Date(now + 3 * 24 * 3600_000).toISOString();
  const weekly = { v: 1, at: new Date(now).toISOString(), providers: { claude: { status: "ok", fetchedAt: new Date(now).toISOString(), windows: [{ id: "7d", label: "Weekly", usedPct: 85, resetsAt }] } } };
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: {} } };
  assert.deepEqual(weeklyQuotaAsks(engine, weekly, now), [], "85% is under the global 98%");
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: { claude: { weeklyAskPercent: 80 } } } };
  assert.equal(weeklyQuotaAsks(engine, weekly, now).length, 1, "85% is over the provider's 80%");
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
