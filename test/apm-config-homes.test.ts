// The APM configuration page saves each key to its home: home routing, the mixed draft with partial failure, the old-layout
// fallback, the read-only repository label, and the contract of the new RPC and the optional fields.
import assert from "node:assert/strict";
import test from "node:test";
import { isHandEditKey, runSaves, saveTargets } from "../client/apm-config-actions.ts";
import { EXPERIMENTS_REFUSAL } from "../shared/config-schema.mjs";
import { configViewSchema, configRows, groupOf, profileEntrySchema, repoFileOf, resetLayerOf, saveFileOf, saveTargetOf, settingsSave, splitSave, type ConfigView } from "../shared/contracts.ts";

const REPO = "acme/widgets";
const machine = { name: "top3", layout: "machine", selectedBy: `profiles.repos.${REPO}` } as const;
const legacy = { name: "top3", layout: "legacy", selectedBy: "active" } as const;
// quota.pausePercent: home settings, set at the top level. dispatch.permissionMode: home settings, set for this repository.
// dispatch.provider: home profile. maintainers: home repo.
const sources: ConfigView["sources"] = {
  "quota.pausePercent": { layer: "settings" },
  "dispatch.permissionMode": { layer: "settings", repo: REPO },
  "dispatch.provider": { layer: "profile", profile: "top3" },
  "dispatch.capacity.planner": { layer: "kit" },
  maintainers: { layer: "repo", file: "origin/main@0123456789ab:.github/apm/config.yml" },
};
const config = { quota: { pausePercent: 90 }, dispatch: { permissionMode: "auto", provider: "codex", capacity: { planner: 1 } }, maintainers: ["alice"] };
const view = (selection?: ConfigView["selection"]): Pick<ConfigView, "profile" | "selection" | "sources" | "config"> => ({ profile: "top3", ...(selection ? { selection } : {}), sources, config });
const mixed = { "dispatch.provider": "claude", "dispatch.capacity.planner": 2, "quota.pausePercent": 80, "dispatch.permissionMode": "accept-edits" };

test("a key's home decides its group and whether it is editable; a repository key is read-only", () => {
  const rows = configRows(view(machine));
  const row = (key: string) => [...rows.values()].flat().find((r) => r.key === key)!;
  assert.deepEqual([row("maintainers").home, row("maintainers").editable], ["repo", false]);
  assert.deepEqual([row("quota.pausePercent").home, row("quota.pausePercent").editable], ["settings", true]);
  assert.deepEqual([row("dispatch.provider").home, row("dispatch.provider").editable], ["profile", true]);
  assert.equal(groupOf("maintainers"), "From the repository");
  assert.notEqual(groupOf("quota.pausePercent"), "From the repository");
  assert.equal(rows.get("From the repository")!.map((r) => r.key).join(), "maintainers");
});

test("submit.language: its home is the repository file, so it is read-only in the new layout and a profile may still replace it in the old one", () => {
  const row = (selection?: ConfigView["selection"]) => [...configRows({ config: { submit: { language: "en" } }, sources: { "submit.language": { layer: "repo" } }, ...(selection ? { selection } : {}) }).values()].flat()[0];
  assert.equal(row(machine).editable, false);
  assert.equal(row(legacy).editable, true);
  assert.equal(row().editable, true);
});

test("the read-only label names the file the repository layer read, else the new file", () => {
  assert.equal(repoFileOf(view(machine)), ".github/apm/config.yml");
  assert.equal(repoFileOf({ sources: { maintainers: { layer: "repo", file: ".github/apm.example.yml" } } }), ".github/apm.example.yml");
  assert.equal(repoFileOf({ sources: { "quota.pausePercent": { layer: "kit" } } }), ".github/apm/config.yml");
});

test("new layout: a mixed draft splits into the profile keys, the settings top level and the repository section (AC-1)", () => {
  assert.deepEqual(saveTargetOf(view(machine), "dispatch.provider"), { to: "profile" });
  assert.deepEqual(saveTargetOf(view(machine), "quota.pausePercent"), { to: "settings" });
  assert.deepEqual(saveTargetOf(view(machine), "dispatch.permissionMode"), { to: "settings", repo: REPO });
  assert.deepEqual(splitSave(view(machine), mixed), {
    profile: { "dispatch.provider": "claude", "dispatch.capacity.planner": 2 },
    settings: { "": { "quota.pausePercent": 80 }, [REPO]: { "dispatch.permissionMode": "accept-edits" } },
  });
  assert.equal(saveTargets(view(machine), mixed), "top3, settings.yml");
  assert.equal(saveTargets(view(machine), { "quota.pausePercent": 80 }), "settings.yml");
});

test("old layout, or a view with no selection: every key saves to the profile, as before (AC-3)", () => {
  for (const selection of [legacy, undefined]) {
    assert.deepEqual(splitSave(view(selection), mixed), { profile: mixed, settings: {} }, String(selection?.layout));
    assert.equal(saveTargets(view(selection), mixed), "top3");
  }
});

function rpcs(fail: { profile?: string; settings?: string } = {}) {
  const calls: unknown[][] = [];
  const out: Parameters<typeof runSaves>[2] = {
    profile: async (name, changes) => { calls.push(["apm.profile.save", name, changes]); if (fail.profile) throw new Error(fail.profile); },
    settings: async (changes, settingsRepo) => { calls.push(["apm.settings.save", changes, settingsRepo]); if (fail.settings) throw new Error(fail.settings); },
  };
  return { calls, out };
}

test("a mixed draft runs one write for each target with its own arguments", async () => {
  const r = rpcs();
  const done = await runSaves(view(machine), mixed, r.out, String);
  assert.deepEqual(r.calls, [
    ["apm.profile.save", "top3", { "dispatch.provider": "claude", "dispatch.capacity.planner": 2 }],
    ["apm.settings.save", { "quota.pausePercent": 80 }, undefined],
    ["apm.settings.save", { "dispatch.permissionMode": "accept-edits" }, REPO],
  ]);
  assert.deepEqual(done.failed, []);
  assert.deepEqual(done.saved.sort(), Object.keys(mixed).sort());
  assert.deepEqual(done.targets, ["top3", "settings.yml", `settings.yml · ${REPO}`]);
});

test("one target fails: its keys stay in the draft with its error, the keys of the other targets are saved (AC-2)", async () => {
  const r = rpcs({ settings: "settings.yml is locked" });
  const done = await runSaves(view(machine), mixed, r.out, (e) => (e as Error).message);
  assert.equal(r.calls.length, 3, "a failure does not stop the next write");
  assert.deepEqual(done.saved.sort(), ["dispatch.capacity.planner", "dispatch.provider"]);
  assert.deepEqual(done.failed, [
    { target: "settings.yml", keys: ["quota.pausePercent"], error: "settings.yml is locked" },
    { target: `settings.yml · ${REPO}`, keys: ["dispatch.permissionMode"], error: "settings.yml is locked" },
  ]);
  const profileDown = await runSaves(view(machine), mixed, rpcs({ profile: "profile is invalid" }).out, (e) => (e as Error).message);
  assert.deepEqual(profileDown.saved.sort(), ["dispatch.permissionMode", "quota.pausePercent"]);
  assert.deepEqual(profileDown.failed.map((f) => f.target), ["top3"]);
});

test("old layout: the draft is one profile write and no settings write (AC-3)", async () => {
  const r = rpcs();
  await runSaves(view(legacy), mixed, r.out, String);
  assert.deepEqual(r.calls, [["apm.profile.save", "top3", mixed]]);
});

test("contract: apm.settings.save input and output; the new view fields are optional, an older payload parses (AC-7)", () => {
  assert.equal(settingsSave.name, "apm.settings.save");
  const input = settingsSave.input;
  assert.ok(input.safeParse({ repo: REPO, changes: { "quota.pausePercent": 80 } }).success);
  assert.ok(input.safeParse({ repo: REPO, changes: { "dispatch.permissionMode": null }, settingsRepo: REPO }).success);
  assert.ok(!input.safeParse({ repo: REPO, changes: {}, settingsRepo: "not a slug" }).success);
  assert.ok(!input.safeParse({ repo: REPO }).success);
  assert.ok(settingsSave.output.safeParse({ ok: true, message: "ok" }).success);
  const base = { repo: REPO, profile: "top3", revision: "r1", config: {}, sources: {}, warnings: [], errors: [], grants: [], file: null };
  const entry = { name: "top3", kind: "local", active: true, file: "top3.yml" };
  const old = configViewSchema.parse({ ...base, profiles: [entry] });
  assert.equal(old.selection, undefined);
  assert.deepEqual(profileEntrySchema.parse(entry), entry);
  const next = configViewSchema.parse({ ...base, selection: machine, profiles: [{ ...entry, default: true, repos: [REPO] }] });
  assert.deepEqual(next.selection, machine);
  assert.deepEqual([next.profiles[0].default, next.profiles[0].repos], [true, [REPO]]);
  assert.ok(configViewSchema.safeParse({ ...base, selection: { name: null, layout: "machine", selectedBy: null }, profiles: [] }).success);
});

test("idle snapshot rows save to the active profile or the winning settings section", () => {
  const first = "engine.snapshotIdleWebhookMaxSeconds";
  const second = "engine.snapshotIdleNoWebhookMaxSeconds";
  const draft = { [first]: 20, [second]: 10 };
  for (const selection of [legacy, machine]) {
    const current = {
      ...view(selection),
      config: { engine: { snapshotIdleWebhookMaxSeconds: 3600, snapshotIdleNoWebhookMaxSeconds: 600 } },
      sources: { ...sources, [first]: { layer: "settings" as const }, [second]: { layer: "settings" as const, repo: REPO } },
    };
    const rows = configRows(current).get("Engine and notify")!;
    for (const key of [first, second]) assert.ok(rows.find(row => row.key === key)?.editable);
    assert.deepEqual(splitSave(current, draft), selection === legacy
      ? { profile: draft, settings: {} }
      : { profile: {}, settings: { "": { [first]: 20 }, [REPO]: { [second]: 10 } } });
  }
});

test("runSaves refuses experiments and repos.<owner/repo>.experiments with no RPC call and keeps them in the draft", async () => {
  const r = rpcs();
  const handKeys = {
    "experiments.eva.enabled": true,
    [`repos.${REPO}.experiments.eva.enabled`]: true,
  };
  const done = await runSaves(view(machine), handKeys, r.out, (e) => (e as Error).message);
  assert.deepEqual(r.calls, [], "refused hand-edit keys must make no RPC call");
  assert.deepEqual(done.saved, []);
  assert.deepEqual(done.targets, []);
  assert.deepEqual(done.failed, [
    { target: "experiments.eva.enabled", keys: ["experiments.eva.enabled"], error: EXPERIMENTS_REFUSAL },
    { target: `repos.${REPO}.experiments.eva.enabled`, keys: [`repos.${REPO}.experiments.eva.enabled`], error: EXPERIMENTS_REFUSAL },
  ]);

  const mixedWithHand = rpcs();
  const partial = await runSaves(view(machine), { "quota.pausePercent": 80, [`repos.${REPO}.experiments.eva.replay`]: true }, mixedWithHand.out, (e) => (e as Error).message);
  assert.deepEqual(mixedWithHand.calls, [["apm.settings.save", { "quota.pausePercent": 80 }, undefined]]);
  assert.deepEqual(partial.saved, ["quota.pausePercent"]);
  assert.deepEqual(partial.failed, [
    { target: `repos.${REPO}.experiments.eva.replay`, keys: [`repos.${REPO}.experiments.eva.replay`], error: EXPERIMENTS_REFUSAL },
  ]);
  assert.equal(isHandEditKey("experiments"), true);
  assert.equal(isHandEditKey("experiments.eva.enabled"), true);
  assert.equal(isHandEditKey(`repos.${REPO}.experiments.eva.enabled`), true);
  assert.equal(isHandEditKey("providers.claude.experiments"), false);
  assert.equal(isHandEditKey("dispatch.experiments"), false);
});

test("saveFileOf returns the file label and key path for profile, top-level settings, repo settings, timeZone and old layout", () => {
  assert.deepEqual(saveFileOf(view(machine), "dispatch.provider"), { file: "profiles/top3.yml", keyPath: "dispatch.provider" });
  assert.deepEqual(saveFileOf({ ...view(machine), profile: "repo:fast" }, "dispatch.provider"), { file: "templates/fast.yml", keyPath: "dispatch.provider" });
  assert.deepEqual(saveFileOf(view(machine), "quota.pausePercent"), { file: "settings.yml", keyPath: "quota.pausePercent" });
  assert.deepEqual(saveFileOf(view(machine), "dispatch.permissionMode"), { file: "settings.yml", keyPath: `repos.${REPO}.dispatch.permissionMode` });
  assert.deepEqual(saveFileOf(view(machine), "report.timeZone"), { file: "settings.yml", keyPath: "report.timeZone" });
  for (const selection of [legacy, undefined]) {
    assert.deepEqual(saveFileOf(view(selection), "dispatch.provider"), { file: "profiles/top3.yml", keyPath: "dispatch.provider" });
    assert.deepEqual(saveFileOf(view(selection), "quota.pausePercent"), { file: "profiles/top3.yml", keyPath: "quota.pausePercent" });
    assert.deepEqual(saveFileOf(view(selection), "dispatch.permissionMode"), { file: "profiles/top3.yml", keyPath: "dispatch.permissionMode" });
    assert.deepEqual(saveFileOf(view(selection), "report.timeZone"), { file: "settings.yml", keyPath: "report.timeZone" });
  }
});

test("resetLayerOf covers runtime, profile, repository settings, top-level settings, kit, repo and read-only rows", () => {
  const v = view(machine);
  assert.equal(resetLayerOf(v, { key: "dispatch.capacity.implementer", editable: true, source: { layer: "runtime", id: "ov-1" } }), "runtime");
  assert.equal(resetLayerOf(v, { key: "dispatch.provider", editable: true, source: { layer: "profile", profile: "top3" } }), "profile");
  assert.equal(resetLayerOf(v, { key: "dispatch.permissionMode", editable: true, source: { layer: "settings", repo: REPO } }), "settings");
  assert.equal(resetLayerOf(v, { key: "quota.pausePercent", editable: true, source: { layer: "settings" } }), "settings");
  assert.equal(resetLayerOf(v, { key: "dispatch.capacity.planner", editable: true, source: { layer: "kit" } }), null);
  assert.equal(resetLayerOf(v, { key: "maintainers", editable: true, source: { layer: "repo" } }), null);
  assert.equal(resetLayerOf(v, { key: "dispatch.provider", editable: false, source: { layer: "runtime", id: "ov-1" } }), null);
  assert.equal(resetLayerOf(v, { key: "dispatch.provider", editable: false, source: { layer: "profile", profile: "top3" } }), null);
  assert.equal(resetLayerOf(v, { key: "quota.pausePercent", editable: false, source: { layer: "settings" } }), null);
  assert.equal(resetLayerOf(view(legacy), { key: "quota.pausePercent", editable: true, source: { layer: "settings" } }), null);
});
