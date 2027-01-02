// Per-provider quota.providers.<p>.startWorkPercent and weeklyAskPercent.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import YAML from "yaml";
import { validateValue } from "../shared/config-schema.mjs";
import { KIT_ROOT, parseConfig, validateConfig } from "../workflow/lib/config.mjs";
import { decide, openDecisions, readDecision, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { backlogBudget, formatQuota, overQuotaTargets, quotaSettingsFor, quotaThresholdsFor, refreshQuota, syncQuotaPauses, usageAvailable, usageProviderStatus } from "../workflow/lib/engine/quota.mjs";
import { applyDecision } from "../workflow/lib/engine/stalled.mjs";
import { attachStore, issue, setup } from "./engine-tick-helper.mjs";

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

// Readings match a real codex weekly report (weeklyAskPercent: 50 reached on 2027-01-02) and the top3 profile's 30% setting.
test("weekly threshold pauses the provider or pool until reset, lifts on reset or raised threshold, and leaves Off pauses untouched (AC-1..AC-4, AC-7)", (t) => {
  const { engine } = setup(t, { issues: [issue(1, ["Ready"])] });
  const store = attachStore(t, engine);
  const now = engine.now();
  const resetsAt = new Date(now + 3 * 24 * 3600_000).toISOString();
  const weekly = (used, provider = "claude", extra = {}) => ({
    v: 1,
    at: new Date(now).toISOString(),
    providers: {
      [provider]: {
        status: "available",
        fetchedAt: new Date(now).toISOString(),
        windows: [
          { id: "5h", label: "5h", usedPct: 20, resetsAt: new Date(now + 3600_000).toISOString() },
          { id: "7d", label: "Weekly", usedPct: used, resetsAt, ...extra },
        ],
      },
    },
  });

  // Global weeklyAskPercent (98): 40% is under it.
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: {} } };
  assert.deepEqual(syncQuotaPauses(engine.config, store, weekly(40), now), [], "40% is under global 98%");
  assert.equal(usageProviderStatus(engine.config, weekly(40), now)("claude").available, true);

  // Per-provider weeklyAskPercent (30): 40% triggers an engine quota pause until weekly reset (AC-1) and admission refuses (AC-7).
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: { claude: { weeklyAskPercent: 30 } } } };
  const paused = syncQuotaPauses(engine.config, store, weekly(40), now);
  assert.deepEqual(paused.map((p) => [p.provider, p.action]), [["claude", "pause"]]);
  const [entry] = store.runtime({ kind: "pause" });
  assert.equal(entry.provider, "claude");
  assert.equal(entry.by, "engine");
  assert.match(entry.reason, /^quota: Weekly 40% >= 30%/);
  assert.equal(entry.until, resetsAt);
  const st = usageProviderStatus(engine.config, weekly(40), now)("claude");
  assert.equal(st.available, false, "admission refuses at or above weeklyAskPercent (AC-7)");
  assert.equal(st.threshold, 30);
  assert.equal(st.resetsAt, resetsAt);
  assert.deepEqual(overQuotaTargets(engine.config, weekly(40), now), ["claude"]);
  assert.match(formatQuota(engine.config, weekly(40), {}, now)[0], /Weekly 40% >= 30%/);
  assert.equal(usageAvailable(engine.config, weekly(40), "claude", now), false, "usageAvailable respects weeklyAskPercent below pausePercent");
  assert.equal(backlogBudget({ ...engine.config, dispatch: { ...engine.config.dispatch, backlog: { ...engine.config.dispatch.backlog, enabled: true, quotaPercent: 70 } } }, weekly(40), now).ok, false, "backlogBudget respects weeklyAskPercent below backlog quotaPercent");

  // Unknown usage does not clear the weekly pause.
  assert.deepEqual(syncQuotaPauses(engine.config, store, null, now), [], "unknown usage keeps pause");
  assert.equal(store.runtime({ kind: "pause" }).length, 1);

  // AC-3: raising weeklyAskPercent above current use clears the pause with the same usage report.
  // Also checks the exact 50% boundary (50% weekly use at weeklyAskPercent: 50 pauses; raising above 50% clears).
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: { claude: { weeklyAskPercent: 50 } } } };
  const clearedByRaise = syncQuotaPauses(engine.config, store, weekly(40), now);
  assert.deepEqual(clearedByRaise.map((p) => [p.provider, p.action]), [["claude", "clear"]]);
  assert.equal(store.runtime({ kind: "pause" }).length, 0);
  assert.equal(usageProviderStatus(engine.config, weekly(40), now)("claude").available, true);
  assert.equal(syncQuotaPauses(engine.config, store, weekly(50), now)[0].action, "pause", "exact threshold 50% >= 50% pauses");
  assert.equal(syncQuotaPauses({ ...engine.config, quota: { ...engine.config.quota, providers: { claude: { weeklyAskPercent: 60 } } } }, store, weekly(50), now)[0].action, "clear", "raising above 50% clears");

  // Re-pause at 60%, then AC-2: clear when usage drops below threshold or after weekly reset.
  assert.equal(syncQuotaPauses(engine.config, store, weekly(60), now)[0].action, "pause");
  assert.equal(syncQuotaPauses(engine.config, store, weekly(10), now)[0].action, "clear", "usage drop clears pause");
  assert.equal(store.runtime({ kind: "pause" }).length, 0);

  // AC-2 (rollover): after resetsAt, the expired weekly window no longer holds the pause.
  const afterReset = Date.parse(resetsAt) + 1000;
  const freshAfterReset = {
    v: 1,
    at: new Date(afterReset).toISOString(),
    providers: {
      claude: {
        status: "available",
        fetchedAt: new Date(afterReset).toISOString(),
        windows: [
          { id: "5h", label: "5h", usedPct: 20, resetsAt: new Date(afterReset + 3600_000).toISOString() },
          { id: "7d", label: "Weekly", usedPct: 60, resetsAt },
        ],
      },
    },
  };
  assert.equal(syncQuotaPauses(engine.config, store, weekly(60), now)[0].action, "pause");
  assert.equal(syncQuotaPauses(engine.config, store, freshAfterReset, afterReset)[0].action, "clear", "rollover past resetsAt clears pause");
  assert.equal(store.runtime({ kind: "pause" }).length, 0);

  // AC-4: a maintainer pause (Off) is never replaced or removed by the weekly check.
  const manual = store.addRuntime({ kind: "pause", provider: "claude", reason: "manual off", by: "alice" });
  assert.deepEqual(syncQuotaPauses(engine.config, store, weekly(80), now), [], "over threshold does not replace manual pause");
  assert.deepEqual(syncQuotaPauses(engine.config, store, weekly(10), now), [], "under threshold does not remove manual pause");
  assert.deepEqual(store.runtime({ kind: "pause" }).map((e) => [e.id, e.by]), [[manual.id, "alice"]]);
  store.removeRuntime((e) => e.id === manual.id, { by: "test", reason: "cleanup" });

  // AC-1 (pool precedence): per-pool weeklyAskPercent pauses only that pool.
  engine.config = {
    ...engine.config,
    dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini", "agy:claude-gpt"] },
    quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 98, providers: { agy: { weeklyAskPercent: 80 }, "agy:gemini": { weeklyAskPercent: 40 } } },
  };
  const poolUsage = {
    v: 1,
    at: new Date(now).toISOString(),
    providers: {
      antigravity: {
        status: "available",
        fetchedAt: new Date(now).toISOString(),
        windows: [
          { id: "gemini_7d", label: "Gemini Weekly", usedPct: 50, resetsAt },
          { id: "claude_7d", label: "Claude Weekly", usedPct: 50, resetsAt },
        ],
      },
    },
  };
  assert.deepEqual(syncQuotaPauses(engine.config, store, poolUsage, now).map((p) => [p.provider, p.action]), [["agy:gemini", "pause"]]);
  assert.equal(usageProviderStatus(engine.config, poolUsage, now)("agy:gemini").available, false);
  assert.equal(usageProviderStatus(engine.config, poolUsage, now)("agy:claude-gpt").available, true);
});

test("refreshQuota creates no kind:quota decision and dismisses open legacy quota decisions (AC-5, AC-6)", async (t) => {
  const { dir, engine } = setup(t, { issues: [issue(1, ["Ready"])] });
  const store = attachStore(t, engine);
  const now = engine.now();
  const resetsAt = new Date(now + 3 * 24 * 3600_000).toISOString();
  engine.config = { ...engine.config, quota: { enabled: true, pausePercent: 90, weeklyAskPercent: 50, providers: {} } };
  engine.backends = {
    paseo: {
      usage: async () => ({
        fetchedAt: new Date(now).toISOString(),
        providers: [{
          providerId: "claude",
          status: "available",
          fetchedAt: new Date(now).toISOString(),
          windows: [{ id: "7d", label: "Weekly", usedPct: 60, resetsAt }],
        }],
      }),
    },
  };

  // Seed an open legacy `kind: "quota"` decision from an older engine.
  const { decision: legacy } = requestDecision(dir, {
    kind: "quota",
    key: `quota:claude@${resetsAt}`,
    target: "provider-claude",
    ref: null,
    maintainerOnly: true,
    question: "claude is at Weekly 60% of its weekly quota. Pause it until the reset?",
    options: [
      { id: "pause", label: "Pause claude", effect: "pauses claude", maintainerOnly: true },
      { id: "continue", label: "Keep using it", effect: "nothing changes", maintainerOnly: true },
    ],
    context: { provider: "claude", until: resetsAt },
  }, now - 60_000);
  assert.equal(openDecisions(dir).length, 1);

  const res = await refreshQuota(engine);
  assert.equal(res.asks, undefined, "refreshQuota emits no weekly asks (AC-5)");
  assert.deepEqual(res.dismissed, [legacy.id], "legacy quota decision is dismissed (AC-6)");
  assert.equal(openDecisions(dir).length, 0, "no open quota decision remains");
  const after = readDecision(dir, legacy.id);
  assert.equal(after.status, "dismissed");
  assert.match(after.dismissed.reason, /weekly quota pause/i);
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude" && e.by === "engine").length, 1, "engine wrote a weekly quota pause instead");

  // A legacy `continue` answer applies cleanly as no-op and does not suppress the weekly pause; raising weeklyAskPercent clears it.
  const { decision: cont } = requestDecision(dir, {
    kind: "quota",
    key: `quota:claude@${resetsAt}:legacy`,
    target: "provider-claude",
    ref: null,
    maintainerOnly: true,
    question: "claude is at Weekly 60% of its weekly quota. Pause it until the reset?",
    options: [
      { id: "pause", label: "Pause claude", effect: "pauses claude", maintainerOnly: true },
      { id: "continue", label: "Keep using it", effect: "nothing changes", maintainerOnly: true },
    ],
    context: { provider: "claude", until: resetsAt },
  }, now - 30_000);
  decide(dir, cont.id, "continue", { by: "alice", maintainers: ["alice"], now });
  applyDecision(engine, readDecision(dir, cont.id), { authorized: true, now });
  assert.equal(readDecision(dir, cont.id).answer.applied.what, "continue");
  assert.equal(store.runtime({ kind: "pause" }).filter((e) => e.provider === "claude" && e.by === "engine").length, 1);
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
