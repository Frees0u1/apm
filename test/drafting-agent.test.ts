import assert from "node:assert/strict";
import test from "node:test";
import { lightChoice, rankProviders } from "../server/drafting-agent.ts";

test("rankProviders: most headroom first, unknown neutral, near-full last, ties keep order", () => {
  assert.deepEqual(rankProviders([{ id: "a", usedPct: 95 }, { id: "b", usedPct: 70 }, { id: "c", usedPct: 10 }, { id: "d", usedPct: null }]), ["c", "d", "b", "a"]);
  assert.deepEqual(rankProviders([{ id: "x", usedPct: null }, { id: "y", usedPct: null }]), ["x", "y"]);
});

test("lightChoice: a light model with low thinking, else the default", () => {
  const m = [
    { id: "opus", label: "Opus", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] },
    { id: "haiku", label: "Haiku", thinkingOptions: [{ id: "medium", label: "Medium" }, { id: "low", label: "Low" }] },
  ];
  assert.deepEqual([lightChoice(m).model?.id, lightChoice(m).thinking], ["haiku", "low"]);
  assert.deepEqual([lightChoice([m[0]]).model?.id, lightChoice([m[0]]).thinking], ["opus", null]);
  assert.equal(lightChoice([]).model, undefined);
});
