// The toolbar's statuses in words (shared/toolbar-status.ts).
import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderBurn } from "../shared/burn-rate.ts";
import { engineStatusItem, liveStatus, quotaStatus, worstStatus } from "../shared/toolbar-status.ts";

const NOW = Date.parse("2026-12-06T10:00:00Z");
const burn = (band: ProviderBurn["band"], projectedPercent: number): ProviderBurn =>
  ({ provider: "claude", window: "5h", usedPercent: 40, resetsAt: "2026-12-06T12:00:00Z", projectedPercent, band });

test("live updates: on, off and unavailable each have words", () => {
  assert.equal(liveStatus(true, false).state, "On");
  assert.equal(liveStatus(false, false).state, "Off, checks every minute");
  assert.equal(liveStatus(false, false).level, "muted");
  assert.equal(liveStatus(false, true).state, "Unavailable");
  assert.equal(liveStatus(true, true).state, "Unavailable", "a failed subscription is not on");
  assert.equal(liveStatus(false, true).level, "warn");
});

test("quota: on pace, high, over limit, no estimate yet and loading", () => {
  assert.equal(quotaStatus([burn("success", 50)]).state, "On pace");
  assert.equal(quotaStatus([burn("warning", 84)]).state, "High");
  assert.equal(quotaStatus([burn("success", 50), burn("danger", 120)]).state, "Over limit");
  assert.equal(quotaStatus([]).state, "No estimate yet");
  assert.equal(quotaStatus(null).state, "Loading");
  assert.match(quotaStatus([burn("warning", 84)]).detail, /claude 5h 84% projected at reset/);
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
  const ok = [engineStatusItem(null, false, NOW), quotaStatus([burn("success", 50)]), liveStatus(false, false)];
  assert.deepEqual(worstStatus(ok), { word: "Status", level: "ok", item: null });
  const high = quotaStatus([burn("warning", 84)]);
  assert.equal(worstStatus([...ok.slice(0, 1), high, ok[2]]).word, "Quota high");
  const over = quotaStatus([burn("danger", 120)]);
  const down = engineStatusItem(null, true, NOW);
  // Danger beats a warning, wherever it sits.
  assert.equal(worstStatus([down, over]).word, "Quota over limit");
  // A tie keeps the order given: the engine is listed first.
  assert.equal(worstStatus([down, high]).word, "Status unavailable");
  assert.equal(worstStatus([high, down]).word, "Quota high");
  assert.equal(worstStatus([liveStatus(false, true), over]).word, "Quota over limit");
});
