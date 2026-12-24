// Shared fixtures of the workflow-engine-quota tests: suspended implementer and verifier runs, the Hand off cards and the usage window.
import assert from "node:assert/strict";
import * as decisions from "../workflow/lib/engine/decisions.mjs";
import * as runs from "../workflow/lib/engine/runs.mjs";
import { filesState } from "../workflow/lib/engine/state/index.mjs";
import { tick } from "../workflow/lib/engine/tick.mjs";
import { attachStore, bare, issue, report, setup } from "./engine-tick-helper.mjs";

// A suspended implementer on agy with its quota exhausted for 5 hours; the profile is then switched to claude.
export async function droppedImplementer(t) {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  const { dir, mem, engine } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  mem.fail(run, LONG);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  const useStore = () => {
    return attachStore(t, engine);
  };
  toClaude(engine);
  return { ...ctx, run, useStore };
}
// A verifier suspended on an agy quota wall (Resets in: hours, so it keeps waiting while the test advances).
export async function suspendedVerifier(t, banner = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.") {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  const { dir, mem, engine, snapshot } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "agy:gemini", providers: ["agy:gemini"], roles: {} } };
  const first = (await tick(engine)).started[0].run;
  mem.finish(first, report({ role: "implementer", run: first, issue: 12, pr: 55, status: "awaiting-approval", next: "verify" }), new Date(engine.now()).toISOString());
  snapshot.prs.push(bare(55, 12));
  await tick(engine);
  const verifier = runs.listRuns(dir, { role: "verifier" })[0].run;
  mem.fail(verifier, banner);
  await tick(engine);
  assert.equal(runs.readRun(dir, verifier).state, "suspended");
  return { ...ctx, verifier };
}
export const toClaude =(engine) => (engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider: "claude", providers: ["claude"], roles: {} } });
export const LONG ="⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 5h0m0s.";
// A suspended implementer on agy:gemini (quota out for 5 hours) in a profile that also has claude. By default the
// provider states no reset: the 2-hour rule applies, and the test sets a 5-hour retryAt (on the suspension and the
// recorded rejection) so that no probe resumes the run while the clock runs. `banner` sets the provider's message
// instead, a stated reset included; `prepare` runs before the suspending tick; `provider` is the run's target.
export const NO_RESET ="⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
export async function mixedSuspended(t, { banner = null, prepare = null, provider = "agy:gemini" } = {}) {
  const ctx = setup(t, { issues: [issue(12, ["Ready"])] });
  const { dir, mem, engine } = ctx;
  engine.config = { ...engine.config, dispatch: { ...engine.config.dispatch, provider, providers: [provider, "claude"], roles: {} } };
  const run = (await tick(engine)).started[0].run;
  prepare?.(ctx);
  mem.fail(run, banner ?? NO_RESET);
  await tick(engine);
  assert.equal(runs.readRun(dir, run).state, "suspended");
  if (!banner) {
    const retryAt = engine.now() + 5 * 3600_000;
    runs.updateRun(dir, run, (r) => ({ suspension: { ...r.suspension, retryAt } }), engine.now());
    filesState(dir).doc("quota-rejections").update((cur) => ({ ...cur, "agy:gemini": { ...cur["agy:gemini"], retryAt } }));
    assert.equal(runs.readRun(dir, run).suspension.resetsAt, null);
  }
  return { ...ctx, run };
}
export const handoffCards =(dir) => decisions.allDecisions(dir).filter((d) => d.kind === "quota-handoff");
export const isoIn =(engine, ms) => new Date(engine.now() + ms).toISOString();
// The quota guard on, and the agy:gemini usage window at 100% until `ms` from now.
export const overGemini =(mem, engine, ms) => {
  engine.config = { ...engine.config, quota: { ...engine.config.quota, enabled: true, pausePercent: 90 } };
  mem.setUsage({ fetchedAt: isoIn(engine, 0), providers: [{ providerId: "antigravity", status: "available", fetchedAt: isoIn(engine, 0), windows: [{ id: "gemini", label: "Gemini", usedPct: 100, resetsAt: isoIn(engine, ms) }] }] });
};
