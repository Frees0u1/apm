import assert from "node:assert/strict";
import test from "node:test";
import { createAnswered } from "../client/answered.ts";
import { aggregateMachineState } from "../shared/machine.mjs";
import { machineFeedSchema } from "../shared/machine-rpc.ts";
import { providerPauses, providerSchema, providerTiles, type ProviderBlock, type RuntimeEntry } from "../shared/panel.ts";

const window = (pool: string) => ({ name: "Session", usedPercent: 42, resetsAt: null, pool });
const claude: ProviderBlock = { name: "claude", allowed: true, running: [], pause: null, quota: null };
const agy: ProviderBlock = { ...claude, name: "agy", quota: { error: null, windows: [window("gemini"), window("claude-gpt")] } };
const pause = (provider: string): RuntimeEntry => ({ provider, id: provider, kind: "pause", by: "me", at: "" });
const tiles = (runtime: RuntimeEntry[] | null, providers = [agy, claude]) => {
  return providerTiles(providers, providerPauses(providers, runtime));
};

test("Top3 shows only its selected targets when usage reports both Antigravity pools", () => {
  const providers = [
    { ...claude, name: "codex", targets: ["codex"] },
    { ...claude, targets: ["claude"] },
    { ...agy, targets: ["agy:gemini"] },
  ].map((provider) => providerSchema.parse(provider));
  const selected = tiles([pause("agy")], providers);
  assert.deepEqual(selected.map(({ key }) => key), ["codex", "claude", "agy:gemini"]);
  assert.deepEqual(selected[2].block.quota?.windows, [window("gemini")]);
  assert.equal(selected[2].block.pause?.provider, "agy");
});

test("provider tiles keep the original provider name for gauges and show only the tile's windows", () => {
  const [gemini, gpt, standalone] = tiles([], [providerSchema.parse(agy), claude]);
  assert.equal(gemini.key, "agy:gemini");
  assert.equal(gemini.block.name, "agy");
  assert.deepEqual(gemini.block.quota?.windows, [window("gemini")]);
  assert.deepEqual(gpt.block.quota?.windows, [window("claude-gpt")]);
  assert.deepEqual(standalone, { key: "claude", block: claude, thresholds: null });
  const older = { ...agy, quota: { error: null, windows: [{ ...window("gemini"), pool: undefined }] } };
  assert.deepEqual(tiles([], [older]), [{ key: "agy", block: older, thresholds: null }]);
});

const own = { kind: "own" };
const th = (pausePercent: number, weeklyAskPercent: number) => ({ enabled: true, pausePercent, weeklyAskPercent, source: { pausePercent: own, weeklyAskPercent: own } });

test("each tile gets the thresholds of its own key; an older engine or a key with no entry gets none (docs/design.md 14.2)", () => {
  const pooled = providerSchema.parse({ ...agy, targets: ["agy:gemini", "agy:claude-gpt"], thresholds: { agy: th(90, 98), "agy:gemini": th(80, 95) } });
  const [gemini, gpt] = tiles([], [pooled]);
  assert.deepEqual(gemini.thresholds, th(80, 95));
  // agy:claude-gpt is a tile, but the map has no entry for it: the card shows no threshold row and opens no back.
  assert.equal(gpt.key, "agy:claude-gpt");
  assert.equal(gpt.thresholds, null);
  const [older] = tiles([], [claude]);
  assert.equal(older.thresholds, null);
});

test("the machine feed keeps each card key's thresholds; the first repository that reports a key gives its values", () => {
  const panel = (thresholds: Record<string, ReturnType<typeof th>>) => ({ providers: [{ ...claude, targets: ["claude"], thresholds }] });
  const state = aggregateMachineState({
    at: "2026-12-31T00:00:00Z", hostname: "host", versions: { pluginRunning: null, pluginOnDisk: null, cli: null }, profile: { default: null, profiles: [], legacy: false },
    repos: [
      { repo: "o/a", host: null, panel: panel({ claude: th(90, 98) }), decisions: [], error: null },
      { repo: "o/b", host: null, panel: panel({ claude: th(50, 60), "claude:x": th(70, 80) }), decisions: [], error: null },
    ],
  });
  const feed = machineFeedSchema.parse(state);
  assert.deepEqual(feed.providers[0].thresholds, { claude: th(90, 98), "claude:x": th(70, 80) });
});

test("a bare base next to its pools shows only the pool tiles", () => {
  const mixed = providerSchema.parse({ ...agy, targets: ["agy", "agy:gemini", "agy:claude-gpt"] });
  assert.deepEqual(tiles([], [mixed]).map(({ key }) => key), ["agy:gemini", "agy:claude-gpt"]);
  // A base-wide pause is inherited by each pool tile, so no bare tile is needed for Resume.
  const paused = tiles([pause("agy")], [mixed]);
  assert.deepEqual(paused.map(({ block }) => block.pause?.provider), ["agy", "agy"]);
  // A bare-only profile keeps its single tile.
  const bare = providerSchema.parse({ ...agy, targets: ["agy"] });
  assert.deepEqual(tiles([], [bare]).map(({ key }) => key), ["agy"]);
});

test("each pool tile shows only its own runs", () => {
  const run = (runId: string, provider: string | null) => ({ run: runId, role: "implementer", ref: { issue: 1, pr: null }, provider });
  const block = providerSchema.parse({
    ...agy,
    targets: ["agy:gemini", "agy:claude-gpt"],
    running: [run("gemini-run", "agy:gemini"), run("gpt-run", "agy:claude-gpt"), run("legacy-run", null)],
  });
  const [gemini, gpt] = tiles([], [block]);
  assert.deepEqual(gemini.block.running.map((r) => r.run), ["gemini-run", "legacy-run"]);
  assert.deepEqual(gpt.block.running.map((r) => r.run), ["gpt-run", "legacy-run"]);
});

test("tiles include both selected pools even when one has no usage yet", () => {
  const provider = { ...agy, targets: ["agy:gemini", "agy:claude-gpt"] };
  const gptPause = pause("agy:claude-gpt");
  const selected = tiles([gptPause], [provider]);
  assert.deepEqual(selected.map(({ key }) => key), provider.targets);
  assert.deepEqual(selected.map(({ block }) => block.quota?.windows), [[window("gemini")], [window("claude-gpt")]]);
  assert.equal(selected[1].block.pause, gptPause);
  assert.deepEqual(tiles([], [{ ...provider, quota: null }]).map(({ key }) => key), provider.targets);
  assert.deepEqual(tiles([], [{ ...provider, targets: ["agy"] }]).map(({ key }) => key), ["agy"]);
  assert.deepEqual(tiles([], [{ ...provider, targets: [], allowed: false }]).map(({ key }) => key), provider.targets);
});

test("a selected pool without matching windows shows unlabelled quota", () => {
  const session = { ...window(""), pool: null };
  const provider = { ...agy, quota: { error: null, windows: [session, window("gemini")] } };
  const [custom, gemini] = tiles([], [{ ...provider, targets: ["agy:custom", "agy:gemini"] }]);
  assert.deepEqual(custom.block.quota?.windows, [session]);
  assert.deepEqual(gemini.block.quota?.windows, [window("gemini")]);
  const claudePool = { ...claude, targets: ["claude:max"], quota: { error: null, windows: [session] } };
  assert.deepEqual(tiles([], [claudePool])[0].block.quota?.windows, [session]);
});

test("a dropped pool keeps its own Resume control until the pause is lifted", () => {
  const providers = [{ ...agy, targets: ["agy:gemini"] }];
  const dropped = pause("agy:claude-gpt");
  const live = providerPauses(providers, [dropped]);
  const a = createAnswered();
  const shown = () => providerTiles(providers, live, (name) =>
    a.overlayProvider("o/r", { name, pause: live.get(name) ?? null }).pause);
  assert.deepEqual(shown().map(({ key, block }) => [key, block.pause]), [["agy:gemini", null], ["agy:claude-gpt", dropped]]);
  const resume = a.pause("o/r", dropped.provider!, false);
  assert.deepEqual(shown().map(({ key }) => key), ["agy:gemini"]);
  a.drop(resume);
  assert.equal(shown()[1].block.pause, dropped);
  assert.equal(tiles([{ ...dropped, expired: true }], providers).length, 1);
});

test("resuming the displayed pool reveals the next pause and a refusal restores the first", () => {
  const providers = [{ ...agy, quota: null }];
  const gemini = pause("agy:gemini");
  const gpt = pause("agy:claude-gpt");
  const live = providerPauses(providers, [gemini, gpt]);
  const a = createAnswered();
  const shown = () => providerTiles(providers, live, (name) =>
    a.overlayProvider("o/r", { name, pause: live.get(name) ?? null }).pause)[0].block.pause;
  assert.equal(shown(), gemini);
  const resume = a.pause("o/r", gemini.provider!, false);
  assert.equal(shown(), gpt);
  a.drop(resume);
  assert.equal(shown(), gemini);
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

test("a provider tile shows an active pool pause when quota windows have no pool names", () => {
  const noQuota = { ...agy, quota: null };
  const older = { ...agy, quota: { error: null, windows: [window("")] } };
  for (const provider of [noQuota, older]) {
    const poolPause = pause("agy:gemini");
    const [tile] = tiles([pause("another:gemini"), poolPause], [provider]);
    assert.equal(tile.key, "agy");
    assert.equal(tile.block.pause, poolPause);
    assert.equal(tile.block.quota, provider.quota);
    const basePause = pause("agy");
    assert.equal(tiles([poolPause, basePause], [provider])[0].block.pause, basePause);
    assert.equal(tiles([{ ...poolPause, expired: true }], [provider])[0].block.pause, null);
  }
});

test("providerPauses and providerTiles expose every paused pool and dropped pool from MachineFeed", () => {
  const geminiPause = pause("agy:gemini");
  const gptPause = pause("agy:claude-gpt");
  const state = aggregateMachineState({
    at: "2026-12-30T10:00:00.000Z",
    hostname: "mini.local",
    versions: { pluginRunning: "0.7.5", pluginOnDisk: "0.7.5", cli: "0.7.5" },
    profile: { default: "work", profiles: ["work"], legacy: false },
    repos: [
      {
        repo: "acme/one",
        host: { checkout: "/src/one", running: true, lastTick: 1, error: null },
        panel: {
          providers: [{ ...agy, targets: ["agy:gemini"] }],
          runtime: [],
        },
        runtime: [geminiPause, gptPause],
      },
    ],
  });
  const feed = machineFeedSchema.parse(state);

  // runtime === null reads p.pauses alongside p.pause, exposing both the active pool and the dropped pool.
  const live = providerPauses(feed.providers, null);
  assert.deepEqual([...live.keys()].sort(), ["agy:claude-gpt", "agy:gemini"]);
  const machineTiles = providerTiles(feed.providers, live);
  assert.deepEqual(
    machineTiles.map(({ key, block }) => [key, block.pause?.provider ?? null]),
    [["agy:gemini", "agy:gemini"], ["agy:claude-gpt", "agy:claude-gpt"]],
  );

  // Explicit empty runtime array still clears pauses and returns an empty map.
  assert.equal(providerPauses(feed.providers, []).size, 0);
});

const quota = (provider: string): RuntimeEntry => ({ provider, id: `q-${provider}`, kind: "pause", by: "engine", reason: "quota: 5h 95%", at: "", until: "2026-12-20T00:00:00Z" });

test("a person's pause outranks a timed pause, which outranks a quota pause, whatever the order (#2663)", () => {
  const timed = { ...pause("claude"), id: "timed", until: "2026-12-20T00:00:00Z" };
  const open = { ...pause("claude"), id: "open" };
  for (const order of [[quota("claude"), timed, open], [open, timed, quota("claude")], [timed, quota("claude"), open]]) {
    assert.equal(providerPauses([claude], order).get("claude")?.id, "open");
  }
  assert.equal(providerPauses([claude], [quota("claude"), timed]).get("claude")?.id, "timed");
  assert.equal(providerPauses([claude], [timed, quota("claude")]).get("claude")?.id, "timed");
});

test("of two timed person pauses the later expiry wins, in the feed and in the tiles (#2663 review)", () => {
  const timed = (id: string, until: string): RuntimeEntry => ({ ...pause("claude"), id, until });
  const early = timed("early", "2026-12-20T10:00:00Z");
  const late = timed("late", "2026-12-20T18:00:00Z");
  assert.equal(providerPauses([claude], [early, late]).get("claude")?.id, "late");
  assert.equal(providerPauses([claude], [late, early]).get("claude")?.id, "late");
  const repo = (name: string, entry: RuntimeEntry) => ({ repo: name, host: null, panel: { providers: [{ ...claude, pause: entry }] }, decisions: [], error: null });
  const feed = (a: RuntimeEntry, b: RuntimeEntry) => aggregateMachineState({
    at: "2026-12-19T10:00:00Z", hostname: "h", versions: { pluginRunning: null, pluginOnDisk: null, cli: null },
    profile: { default: null, profiles: [], legacy: false },
    repos: [repo("a/one", a), repo("a/two", b)],
  } as never);
  assert.equal(feed(early, late).pauses.find((p: RuntimeEntry) => p.provider === "claude")?.id, "late");
  assert.equal(feed(late, early).pauses.find((p: RuntimeEntry) => p.provider === "claude")?.id, "late");
});

test("the machine feed keeps a person's pause when another repository reports the quota pause first (#2663)", () => {
  const repo = (name: string, entry: RuntimeEntry) => ({ repo: name, host: null, panel: { providers: [{ ...claude, pause: entry }] }, decisions: [], error: null });
  const state = aggregateMachineState({
    at: "2026-12-19T10:00:00Z", hostname: "h", versions: { pluginRunning: null, pluginOnDisk: null, cli: null },
    profile: { default: null, profiles: [], legacy: false },
    repos: [repo("a/one", quota("claude")), repo("a/two", pause("claude"))],
  } as never);
  assert.equal(state.pauses.find((p: RuntimeEntry) => p.provider === "claude")?.by, "me");
  assert.equal(machineFeedSchema.parse(state).providers[0]?.pause?.by, "me");
});

test("a person's pause on the base wins over a pool's quota pause, and the pool's own person pause wins over the base (#2663)", () => {
  const providers = [{ ...agy, targets: ["agy:gemini", "agy:claude-gpt"] }];
  const view = (list: RuntimeEntry[]) => Object.fromEntries(providerTiles(providers, providerPauses(providers, list)).map((x) => [x.key, x.block.pause?.by ?? null]));
  assert.deepEqual(view([quota("agy:gemini"), pause("agy")]), { "agy:gemini": "me", "agy:claude-gpt": "me" });
  assert.deepEqual(view([quota("agy:gemini")]), { "agy:gemini": "engine", "agy:claude-gpt": null });
  assert.deepEqual(view([{ ...pause("agy:gemini"), by: "ann" }, quota("agy")]), { "agy:gemini": "ann", "agy:claude-gpt": "engine" });
});
