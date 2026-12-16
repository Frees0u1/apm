import assert from "node:assert/strict";
import test from "node:test";
import { pickProvider } from "../workflow/lib/engine/balancer.mjs";

const now = Date.parse("2026-01-01T00:00:00Z");
const rep = (id, used) => [id, { status: "ok", fetchedAt: new Date(now).toISOString(), windows: [{ id: "5h", label: "5h", usedPct: used, resetsAt: null }] }];
const usage = (o) => ({ at: new Date(now).toISOString(), providers: Object.fromEntries(Object.entries(o).map(([k, v]) => rep(k, v))) });
const config = { quota: { enabled: true, pausePercent: 90 } };
const pick = (extra) => pickProvider({ config, now, candidates: ["claude", "codex"], ...extra });

test("balancer: the provider with more headroom wins", () => {
  const r = pick({ usage: usage({ claude: 70, codex: 20 }) });
  assert.equal(r.target, "codex");
});

test("balancer: load shifts the choice and capacity scales it", () => {
  const u = usage({ claude: 20, codex: 30 });
  assert.equal(pick({ usage: u, load: { claude: 2 } }).target, "codex");
  assert.equal(pick({ usage: u, load: { claude: 2 }, capacity: { claude: 8 } }).target, "claude");
});

test("balancer: over-quota, paused and unavailable providers are excluded with a reason", () => {
  const u = usage({ claude: 95, codex: 10 });
  const r = pick({ usage: u });
  assert.equal(r.target, "codex");
  assert.equal(r.ranked.find((x) => x.target === "claude").excluded, "over quota");
  assert.equal(pick({ usage: u, paused: ["codex"] }).target, null);
  assert.equal(pick({ usage: usage({}), isAvailable: (t) => t !== "claude" }).target, "codex");
});

test("balancer: ties keep candidate order; unknown usage counts as neutral headroom", () => {
  assert.equal(pick({ usage: usage({}) }).target, "claude");
  assert.equal(pick({ usage: usage({ claude: 80 }) }).target, "codex");
});

test("balancer: no candidates", () => {
  assert.equal(pickProvider({ config, candidates: [] }).target, null);
});
