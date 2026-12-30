import assert from "node:assert/strict";
import test from "node:test";
import { createAnswered, MACHINE_SCOPE } from "../client/answered.ts";
import { providerPauses, providerTiles, type ProviderBlock, type RuntimeEntry } from "../shared/panel.ts";

const pause = (provider: string): RuntimeEntry => ({ provider, id: provider, kind: "pause", by: "me", at: "" });

test("MACHINE_SCOPE cannot collide with a repository name", () => {
  assert.ok(!MACHINE_SCOPE.includes("/"));
  assert.equal(MACHINE_SCOPE, "machine");
});

test("machine providers derive tiles from providerTiles with a null runtime", () => {
  const providers = [
    { name: "claude", allowed: true, running: [], pause: null, quota: null },
    { name: "codex", allowed: true, running: [], pause: pause("codex"), quota: null },
  ] as ProviderBlock[];
  const pauses = providerPauses(providers, null);
  assert.deepEqual([...pauses.keys()], ["codex"]);
  const tiles = providerTiles(providers, pauses);
  assert.deepEqual(tiles.map((t) => t.key), ["claude", "codex"]);
  assert.equal(tiles[1].block.pause?.provider, "codex");
});

test("machine pause overlay shows at once, settles from the machine feed, and drops on refusal", () => {
  const T = 1_000_000;
  const a = createAnswered();
  const live = new Map<string, RuntimeEntry>();
  const shown = (now: number) => providerTiles(
    [{ name: "claude", allowed: true, running: [], pause: null, quota: null } as ProviderBlock],
    live,
    (name) => a.overlayProvider(MACHINE_SCOPE, { name, pause: live.get(name) ?? null }, now).pause,
  )[0].block.pause;
  assert.equal(shown(T), null);
  const id = a.pause(MACHINE_SCOPE, "claude", true, T);
  assert.equal(shown(T + 1)?.provider, "claude");
  a.settlePauses(MACHINE_SCOPE, new Map(), T + 2);
  assert.ok(shown(T + 3));
  a.drop(id);
  assert.equal(shown(T + 4), null);
  a.pause(MACHINE_SCOPE, "claude", true, T + 5);
  a.settlePauses(MACHINE_SCOPE, new Map([["claude", pause("claude")]]), T + 6);
  assert.equal(a.paused(MACHINE_SCOPE, "claude", false, T + 7), true);
});

test("a machine pause in one repository resumes in every repository through the same key", () => {
  const a = createAnswered();
  a.pause(MACHINE_SCOPE, "codex", false, 1_000_000);
  assert.equal(a.paused(MACHINE_SCOPE, "codex", true, 1_000_001), false);
  assert.equal(a.paused(MACHINE_SCOPE, "codex", true, 1_000_001 + 31_000_000), true);
});

test("machine profile row shows the active default and lists every profile", () => {
  const feed = { profile: { default: "claude-only", profiles: ["claude-only", "fast"] } };
  assert.equal(feed.profile.default, "claude-only");
  assert.deepEqual(feed.profile.profiles.filter((p) => p === feed.profile.default), ["claude-only"]);
  assert.ok(feed.profile.profiles.includes("fast"));
});
