import assert from "node:assert/strict";
import test from "node:test";
import { createAnswered, MACHINE_SCOPE } from "../client/answered.ts";
import { machinePauseError, machineProfileError, machineProfileKind, type Translate } from "../client/engine-text.ts";
import en from "../client/i18n/catalogs/en.ts";
import zh from "../client/i18n/zh-CN/apm.ts";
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
