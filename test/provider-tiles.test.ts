import assert from "node:assert/strict";
import test from "node:test";
import { providerPauses, providerTiles, type ProviderBlock, type RuntimeEntry } from "../shared/panel.ts";

const window = (pool: string) => ({ name: "Session", usedPercent: 42, resetsAt: null, pool });
const claude: ProviderBlock = { name: "claude", allowed: true, running: [], pause: null, quota: null };
const agy: ProviderBlock = { ...claude, name: "agy", quota: { error: null, windows: [window("gemini"), window("claude-gpt")] } };
const pause = (provider: string): RuntimeEntry => ({ provider, id: provider, kind: "pause", by: "me", at: "" });
const tiles = (runtime: RuntimeEntry[] | null, providers = [agy, claude]) => {
  const pauses = providerPauses(providers, runtime);
  return providerTiles(providers, (key) => pauses.get(key) ?? null);
};

test("provider tiles keep the original provider name for gauges and show only the tile's windows", () => {
  const [gemini, gpt, standalone] = tiles([]);
  assert.equal(gemini.key, "agy:gemini");
  assert.equal(gemini.block.name, "agy");
  assert.deepEqual(gemini.block.quota?.windows, [window("gemini")]);
  assert.deepEqual(gpt.block.quota?.windows, [window("claude-gpt")]);
  assert.deepEqual(standalone, { key: "claude", block: claude });
  const older = { ...agy, quota: { error: null, windows: [{ ...window("gemini"), pool: undefined }] } };
  assert.deepEqual(tiles([], [older]), [{ key: "agy", block: older }]);
});

test("an exact pool pause wins over the base pause and the other pool inherits the base pause", () => {
  const scope = (runtime: RuntimeEntry[]) => tiles(runtime).map((tile) => tile.block.pause?.provider ?? null);
  assert.deepEqual(scope([]), [null, null, null]);
  assert.deepEqual(scope([pause("agy:gemini")]), ["agy:gemini", null, null]);
  assert.deepEqual(scope([pause("agy:gemini"), pause("agy"), pause("claude")]), ["agy:gemini", "agy", "claude"]);
  assert.deepEqual(scope([{ ...pause("agy"), expired: true }]), [null, null, null]);
  const reported = [{ ...agy, pause: pause("agy:gemini") }];
  assert.deepEqual(tiles(null, reported).map((tile) => tile.block.pause?.provider ?? null), ["agy:gemini", null]);
  assert.deepEqual(tiles([], reported).map((tile) => tile.block.pause?.provider ?? null), [null, null]);
});
