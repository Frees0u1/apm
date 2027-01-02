// The plain labels of the Settings rows (client/setting-labels.ts): every config key has a label in both languages, the
// label words are one function for all tabs, and the source badge hides for a kit default only.
import assert from "node:assert/strict";
import test from "node:test";
import { joinKey, SCHEMA } from "../shared/config-schema.mjs";
import { CATALOGS } from "../client/i18n/catalogs/index.ts";
import { createI18n } from "../client/i18n/index.ts";
import { hasSettingLabel, rowLabel, settingLabel, showsSourceBadge } from "../client/setting-labels.ts";

type Node = { t: string; fields?: Record<string, Node>; values?: Node; keys?: string[]; variants?: Node[] };

// Every leaf key of the schema, with a sample name for each map entry. An open `any` node has no fixed keys.
function leafKeys(n: Node, at: string[] = []): string[] {
  if (n.t === "object" && n.fields) return Object.entries(n.fields).flatMap(([k, v]) => leafKeys(v, [...at, k]));
  if (n.t === "map" && n.values) {
    // The key of a map itself has no row: its entries do. The bare key of `permissions.rules` is tested by name below.
    return leafKeys(n.values, [...at, n.keys?.[0] ?? "sample"]);
  }
  if (n.t === "union") {
    const obj = n.variants?.find((v) => v.t === "object");
    return [joinKey(at), ...(obj ? leafKeys(obj, at) : [])];
  }
  return at.length && n.t !== "any" ? [joinKey(at)] : [];
}

test("every key of the schema has a plain label", () => {
  const keys = leafKeys(SCHEMA as unknown as Node).filter((k) => k && !k.endsWith(".sample"));
  assert.ok(keys.length > 100, `${keys.length} keys`);
  const missing = keys.filter((k) => !hasSettingLabel(k));
  assert.deepEqual(missing, []);
});

test("a label reads as words, not as the key, in en and zh-CN", () => {
  const { t, setLanguage } = createI18n(CATALOGS);
  assert.equal(settingLabel("dispatch.capacity.implementer", t), "Implementer agents at a time");
  assert.equal(settingLabel("quota.pausePercent", t), "Pause a provider at (%)");
  assert.equal(settingLabel("quota.providers.claude.pausePercent", t), "claude: pause at (%)");
  assert.equal(settingLabel("providers.codex.tiers.deep", t), "codex: model of the deep tier");
  assert.equal(settingLabel("providers.codex.pools.alt.tiers.deep", t), "codex: model of the deep tier (pool alt)");
  assert.equal(settingLabel("repos.acme/widgets.quota.pausePercent", t), "Pause a provider at (%)");
  assert.equal(settingLabel("mcp.servers.x.env[0]", t), "x: environment variables");
  setLanguage("zh-CN");
  assert.equal(settingLabel("dispatch.capacity.planner", t), "同时运行的 Planner Agent 数");
  assert.equal(settingLabel("quota.pausePercent", t), "暂停提供方的用量（%）");
});

// The keys that the key list (workflow/lib/config/key-levels.mjs) emits and the schema walk above cannot reach.
test("keys of the key list that the schema walk misses have a label with no open placeholder", () => {
  const { t } = createI18n(CATALOGS);
  const keys = [
    "permissions.rules", "repos.acme/widgets.experiments.eva", ...["enabled", "replay", "issueIntake", "strategyTrials", "rollout"].map((l) => `repos.acme/widgets.experiments.eva.${l}`),
    "mcp.servers.x.headers.Authorization",
  ];
  for (const key of keys) {
    assert.equal(hasSettingLabel(key), true, key);
    for (const lang of ["en", "zh-CN"]) {
      const { t: tl, setLanguage } = createI18n(CATALOGS);
      setLanguage(lang);
      assert.doesNotMatch(settingLabel(key, tl), /[{}]/, `${lang} ${key}`);
    }
  }
  assert.equal(settingLabel("mcp.servers.x.headers.Authorization", t), "x: header Authorization");
  assert.equal(settingLabel("permissions.rules", t), "Permission rules");
});

test("a map key with no name or an unknown pool key shows the raw key, and a dotted model name stays whole", () => {
  const { t } = createI18n(CATALOGS);
  for (const key of ["dispatch.capacity", "dispatch.roles", "permissions.policies", "providers.codex.tiers", "providers.codex.models"]) {
    assert.equal(settingLabel(key, t), key, key);
  }
  assert.equal(hasSettingLabel("providers.codex.pools.alt.custom"), false);
  assert.equal(settingLabel("providers.codex.pools.alt.custom", t), "providers.codex.pools.alt.custom");
  assert.equal(settingLabel('providers.claude.pools.alt.models["claude-4.5"]', t), "claude: model for claude-4.5 (pool alt)");
});

test("a key with no label keeps the raw key as a mono label", () => {
  const { t } = createI18n(CATALOGS);
  assert.equal(hasSettingLabel("no.such.key"), false);
  assert.equal(settingLabel("no.such.key", t), "no.such.key");
  assert.deepEqual(rowLabel("no.such.key", t), { label: "no.such.key", mono: true });
  assert.deepEqual(rowLabel("dispatch.maxOpenIssues", t), { label: "Open issues at a time", mono: false, keyLine: "dispatch.maxOpenIssues" });
});

test("the source badge hides for a kit default and shows for every other layer", () => {
  assert.equal(showsSourceBadge({ layer: "kit" }), false);
  for (const layer of ["repo", "settings", "profile", "runtime", "host", "host-zone"]) assert.equal(showsSourceBadge({ layer }), true, layer);
});
