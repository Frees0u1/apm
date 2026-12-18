// The toolbar's statuses in words (shared/toolbar-status.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { bandOf, type ProviderSpeed } from "../shared/burn-rate.ts";
import { engineStatusItem, liveStatus, quotaStatus, worstStatus } from "../shared/toolbar-status.ts";

const NOW = Date.parse("2026-12-06T10:00:00Z");
// A provider filling at `perMin` against a red line of `redline` percent per minute (null: no reset known).
const speed = (perMin: number, redline: number | null = 0.5, provider = "claude"): ProviderSpeed => {
  const ratio = redline == null ? null : redline === 0 ? (perMin > 0 ? Infinity : 0) : perMin / redline;
  return { provider, window: "Session", usedPercent: 40, resetsAt: "2026-12-06T12:00:00Z", projectedPercent: 50, speed: { perMin, redline, ratio, band: ratio == null ? null : bandOf(ratio * 100), trend: "flat" } };
};
const idle = () => speed(0);
const noSpeed = (provider = "codex"): ProviderSpeed => ({ ...speed(0), provider, speed: null });

test("live updates: on, off and unavailable each have words", () => {
  assert.equal(liveStatus(true, false).state, "On");
  assert.equal(liveStatus(false, false).state, "Off, checks every minute");
  assert.equal(liveStatus(false, false).level, "muted");
  assert.equal(liveStatus(false, true).state, "Unavailable");
  assert.equal(liveStatus(true, true).state, "Unavailable", "a failed subscription is not on");
  assert.equal(liveStatus(false, true).level, "warn");
});

test("quota: the state is the worst band's word and the fastest speed; loading, no window and no speed have words", () => {
  assert.equal(quotaStatus([speed(0.2)]).state, "On pace · 0.20 %/min");
  assert.equal(quotaStatus([speed(0.4)]).state, "High · 0.40 %/min");
  assert.equal(quotaStatus([idle(), speed(1.2, 0.25, "codebuddy")]).state, "Over limit · 1.2 %/min");
  assert.equal(quotaStatus([idle()]).state, "On pace · 0 %/min");
  assert.equal(quotaStatus([]).state, "No estimate yet");
  assert.equal(quotaStatus(null).state, "Loading");
  assert.equal(quotaStatus([noSpeed()]).state, "No speed yet");
  assert.equal(quotaStatus([noSpeed()]).level, "muted");
});

test("quota: the detail lists each provider's speed and red line, and says so for a provider with no speed", () => {
  const detail = quotaStatus([speed(0.33, 0.49), noSpeed()]).detail;
  assert.match(detail, /claude Session 0\.33 %\/min \(red line 0\.49\)/);
  assert.match(detail, /codex Session no speed yet/);
  assert.doesNotMatch(detail, /NaN|Infinity/);
});

test("quota: each pool of a provider is its own entry in the detail; the state uses the fastest speed and the worst band", () => {
  const item = quotaStatus([speed(1.2, 0.25, "agy:gemini"), speed(0.1, 0.5, "agy:claude-gpt"), speed(0.2)]);
  assert.match(item.detail, /agy:gemini Session 1\.2 %\/min \(red line 0\.25\) · agy:claude-gpt Session 0\.10 %\/min \(red line 0\.50\) · claude Session/);
  assert.equal(item.state, "Over limit · 1.2 %/min");
  assert.equal(item.short, "Quota over limit 1.2 %/min");
});

test("quota: a spent window (red line 0) and an unknown red line never print NaN or Infinity", () => {
  const spent = quotaStatus([speed(0.5, 0)]);
  assert.equal(spent.level, "danger");
  const unknown = quotaStatus([speed(0.5, null)]);
  assert.equal(unknown.state, "0.50 %/min");
  assert.equal(unknown.level, "muted");
  for (const s of [spent, unknown]) assert.doesNotMatch(`${s.state} ${s.detail} ${s.short}`, /NaN|Infinity/);
});

test("engine: loading, unavailable and the engine's own state words", () => {
  assert.equal(engineStatusItem(null, false, NOW).state, "Loading");
  assert.equal(engineStatusItem(null, true, NOW).state, "Status unavailable");
  const broken = { host: { checkout: "/x", running: false, lastTick: null, error: "boom" }, panel: null, error: null, counts: { runs: 0, waits: 0 }, pauses: [] } as never;
  const item = engineStatusItem(broken, false, NOW);
  assert.equal(item.state, "Engine error");
  assert.equal(item.level, "danger");
  assert.equal(item.short, "Engine error");
});

test("the compact button says Status while all is well, and otherwise the worst condition", () => {
  const ok = [engineStatusItem(null, false, NOW), quotaStatus([speed(0.2)]), liveStatus(false, false)];
  assert.deepEqual(worstStatus(ok), { word: "Status", level: "ok", item: null });
  const high = quotaStatus([speed(0.4)]);
  assert.equal(worstStatus([...ok.slice(0, 1), high, ok[2]]).word, "Quota high 0.40 %/min");
  const over = quotaStatus([speed(1.2)]);
  const down = engineStatusItem(null, true, NOW);
  // Danger beats a warning, wherever it sits.
  assert.equal(worstStatus([down, over]).word, "Quota over limit 1.2 %/min");
  // A tie keeps the order given: the engine is listed first.
  assert.equal(worstStatus([down, high]).word, "Status unavailable");
  assert.equal(worstStatus([high, down]).word, "Quota high 0.40 %/min");
  assert.equal(worstStatus([liveStatus(false, true), over]).word, "Quota over limit 1.2 %/min");
});
