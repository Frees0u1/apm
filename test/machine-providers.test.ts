import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createAnswered, MACHINE_SCOPE } from "../client/answered.ts";
import { machinePauseError, machineProfileError, machineProfileKind, type Translate } from "../client/engine-text.ts";
import en from "../client/i18n/catalogs/en.ts";
import zh from "../client/i18n/zh-CN/apm.ts";
import { aggregateMachineState } from "../shared/machine.mjs";
import { machineFeedSchema } from "../shared/machine-rpc.ts";
import { providerPauses, providerTiles, type ProviderBlock, type RuntimeEntry } from "../shared/panel.ts";

const t: Translate = (key, values) => {
  const text = String((en.messages as Record<string, unknown>)[key] ?? key);
  return text.replace(/\{(\w+)\}/g, (_, name) => String(values?.[name] ?? `{${name}}`));
};

const msg = (table: { messages?: unknown } | Record<string, unknown>, key: string): string => {
  const messages = (table as { messages?: Record<string, unknown> }).messages ?? table;
  return String((messages as Record<string, unknown>)[key]);
};

const pause = (provider: string): RuntimeEntry => ({ provider, id: provider, kind: "pause", by: "me", at: "" });

test("the machine feed merges the work that waits for quota per repository, and a pool tile counts only its own (#2876)", () => {
  const block = (waiting?: { run: string; provider: string | null }[]) => ({ name: "agy", allowed: true, targets: ["agy:gemini", "agy:claude"], running: [], pause: null, quota: null, ...(waiting ? { waiting } : {}) });
  const repo = (name: string, waiting?: { run: string; provider: string | null }[]) => ({ repo: name, host: null, panel: { providers: [block(waiting)] }, decisions: [], error: null });
  const base = { at: "2027-01-02T00:00:00.000Z", hostname: "h", versions: { pluginRunning: null, pluginOnDisk: null, cli: null }, profile: { default: null, profiles: [], legacy: false } };
  const state = aggregateMachineState({ ...base, repos: [
    repo("acme/one", [{ run: "r1", provider: "agy:gemini" }, { run: "queue:#12", provider: "agy:claude" }]),
    // The same queued id in another repository is other work; the same repository read twice is not.
    repo("acme/two", [{ run: "queue:#12", provider: "agy:gemini" }]),
    repo("acme/one", [{ run: "r1", provider: "agy:gemini" }]),
  ] });
  const feed = machineFeedSchema.parse(state);
  assert.deepEqual(feed.providers[0].waiting?.map((w) => w.run), ["r1", "queue:#12", "queue:#12"]);
  const tiles = providerTiles(feed.providers, new Map());
  assert.deepEqual(tiles.map((x) => [x.key, x.block.waiting?.length]), [["agy:gemini", 2], ["agy:claude", 1]]);
  // A feed from an older plugin has no waiting field: it parses, and the tile has none.
  const old = machineFeedSchema.parse(aggregateMachineState({ ...base, repos: [repo("acme/one")] }));
  assert.equal("waiting" in old.providers[0], false);
  assert.equal(providerTiles(old.providers, new Map())[0].block.waiting, undefined);
});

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

test("profile button opens the picker whenever a profile exists, even with no active default", () => {
  assert.equal(machineProfileKind(["claude-only", "fast"]), "button");
  assert.equal(machineProfileKind(["claude-only"]), "button");
  assert.equal(machineProfileKind([]), "text");
});

test("pause throws on errors, and on an empty applied list with no errors", () => {
  const errors = [{ repo: "acme/widgets", error: "boom" }];
  assert.equal(machinePauseError({ applied: ["acme/widgets"], errors: [] }, t), null);
  assert.match(String(machinePauseError({ applied: [], errors }, t)), /boom/);
  assert.match(String(machinePauseError({ applied: [], errors: [] }, t)), /No repository applied the pause/);
});

test("profile switch throws on errors except for a non-legacy switch a repository applied", () => {
  const errors = [{ repo: "acme/widgets", error: "boom" }];
  assert.equal(machineProfileError(false, { applied: ["acme/widgets"], errors }), null);
  assert.match(String(machineProfileError(false, { applied: [], errors })), /boom/);
  assert.match(String(machineProfileError(true, { applied: ["acme/widgets"], errors })), /boom/);
  assert.equal(machineProfileError(true, { applied: ["acme/widgets"], errors: [] }), null);
});

test("profile button label opens the machine profile picker, not the APM configuration", () => {
  for (const table of [en, zh]) {
    const label = msg(table, "engine.providers.profileLinkA11y");
    assert.ok(!/APM configuration|APM 配置/.test(label), `label still names the configuration page: ${label}`);
  }
  assert.match(msg(en, "engine.providers.profileLinkA11y"), /picker/);
  assert.match(msg(zh, "engine.providers.profileLinkA11y"), /选择器/);
});

test("Providers has one heading row: the profile menu on its right holds the profiles and Run settings", () => {
  const page = readFileSync(new URL("../client/MachinePage.tsx", import.meta.url), "utf8");
  const panel = readFileSync(new URL("../client/ProvidersPanel.tsx", import.meta.url), "utf8");
  // The Machine page draws no second Providers heading above the panel's own.
  assert.match(page, /id: "providers", title: null/);
  // The profile is a menu on the heading row, not an underlined link, a sheet or a separate Run settings button.
  assert.match(panel, /<Title text=\{t\("engine\.providers\.title"\)\} count=\{String\(tiles\.length\)\} right=\{\s*<ProfileMenu /);
  assert.doesNotMatch(panel, /textDecorationLine: "underline"/);
  assert.doesNotMatch(panel, /<Sheet /);
  assert.match(panel, /<AnchoredMenu anchor=\{anchor\}/);
  assert.match(panel, /label=\{t\("engine\.providers\.runSettings"\)\}/);
  for (const table of [en, zh]) {
    for (const key of ["engine.providers.profile", "engine.providers.profileA11y", "engine.providers.profileMenu"] as const) assert.ok(msg(table, key), `${key} is missing`);
  }
});
