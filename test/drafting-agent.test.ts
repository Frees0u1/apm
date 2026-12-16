import assert from "node:assert/strict";
import test from "node:test";
import { lightChoice, rankProviders } from "../server/drafting-agent.ts";

test("rankProviders: most headroom first, unknown neutral, near-full last, ties keep order", () => {
  assert.deepEqual(rankProviders([{ id: "a", usedPct: 95 }, { id: "b", usedPct: 70 }, { id: "c", usedPct: 10 }, { id: "d", usedPct: null }]), ["c", "d", "b", "a"]);
  assert.deepEqual(rankProviders([{ id: "x", usedPct: null }, { id: "y", usedPct: null }]), ["x", "y"]);
});

test("lightChoice: uses the provider's configured light tier and thinking, else default + low", () => {
  const m = [
    { id: "opus", label: "Opus", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] },
    { id: "claude-haiku-5-5", label: "Haiku 5.5", aliases: ["haiku"], thinkingOptions: [{ id: "medium", label: "Medium" }, { id: "low", label: "Low" }] },
  ];
  assert.deepEqual([lightChoice(m, { model: "claude-haiku-5-5", thinking: "low" }).model?.id, lightChoice(m, { model: "claude-haiku-5-5", thinking: "low" }).thinking], ["claude-haiku-5-5", "low"]);
  assert.deepEqual([lightChoice(m, { model: "haiku", thinking: null }).model?.id, lightChoice(m, { model: "haiku", thinking: null }).thinking], ["claude-haiku-5-5", null]);
  assert.deepEqual([lightChoice([m[0]]).model?.id, lightChoice([m[0]]).thinking], ["opus", null]);
  assert.equal(lightChoice([]).model, undefined);
});
