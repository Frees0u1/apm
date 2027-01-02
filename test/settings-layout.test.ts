// The Settings layout (client/settings-layout.ts): levels, machine layers, change paths, secrets and the repository check.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConfigKeyRow, ConfigKeys } from "../shared/panel.ts";
import { changePathOf, configKeysKey, keysFor, machineGroups, machineLayerOf, placeOf, rowsOfLevel, shownValue, uniqueRows } from "../client/settings-layout.ts";

const row = (over: Partial<ConfigKeyRow> & { key: string }): ConfigKeyRow => ({
  value: 1, level: "machine", layer: "settings", file: "settings.yml", keyPath: over.key, home: "settings", change: "board", ...over,
});
const rows: ConfigKeyRow[] = [
  row({ key: "a.kit", level: "kit", layer: "kit", file: "kit", home: "settings" }),
  row({ key: "b.kit.none", level: "kit", layer: "kit", file: "kit", home: null, change: "none" }),
  row({ key: "c.repo", level: "repo", layer: "repo", file: ".github/apm/config.yml", home: "repo", change: "pr" }),
  row({ key: "d.top", layer: "settings" }),
  row({ key: "e.repoSettings", layer: "settings:acme/widgets", keyPath: "repos.acme/widgets.e.repoSettings" }),
  row({ key: "f.profile", layer: "profile", file: "profiles/fast.yml", home: "profile" }),
  row({ key: "g.runtime", layer: "runtime", file: "runtime.json", keyPath: "ov-1" }),
  row({ key: "repos.acme/widgets.experiments.eva.enabled", value: null, layer: "settings:acme/widgets", change: "hand", note: "not set" }),
  row({ key: "mcp.servers.x.env[0]", value: "TOKEN_NAME", secret: "set", layer: "settings" }),
];

test("each level holds its own rows, each key once", () => {
  assert.deepEqual(rowsOfLevel(rows, "kit").map((r) => r.key), ["a.kit", "b.kit.none"]);
  assert.deepEqual(rowsOfLevel(rows, "repo").map((r) => r.key), ["c.repo"]);
  assert.equal(rowsOfLevel(rows, "machine").length, 6);
  assert.equal(uniqueRows([...rows, ...rows]).length, rows.length);
});

test("This machine separates top-level settings, repository settings, the selected profile and runtime overrides", () => {
  assert.deepEqual(machineGroups(rows).map((g) => [g.layer, g.rows.map((r) => r.key)]), [
    ["settings", ["d.top", "mcp.servers.x.env[0]"]],
    ["repoSettings", ["e.repoSettings", "repos.acme/widgets.experiments.eva.enabled"]],
    ["profile", ["f.profile"]],
    ["runtime", ["g.runtime"]],
  ]);
  assert.equal(machineLayerOf(row({ key: "x", layer: "host" })), "settings");
  assert.equal(machineLayerOf(row({ key: "x", layer: "local-rules" })), "settings");
});

test("change paths: PR, board home, override, hand edit, none; a kit default names its board home without an editor", () => {
  assert.equal(changePathOf(rows[2]), "pr");
  assert.equal(changePathOf(rows[0]), "settings");
  assert.equal(changePathOf(rows[1]), "none");
  assert.equal(changePathOf(rows[5]), "profile");
  assert.equal(changePathOf(rows[6]), "override");
  assert.equal(changePathOf(rows[7]), "hand");
});

test("a secret row shows Set or Not set and never the name behind it; an unset hand-edit key shows no value", () => {
  assert.deepEqual(shownValue(rows[8]), { kind: "secret", state: "set" });
  assert.deepEqual(shownValue({ ...rows[8], secret: "not set" }), { kind: "secret", state: "not set" });
  assert.deepEqual(shownValue(rows[7]), { kind: "unset" });
  assert.deepEqual(shownValue(rows[3]), { kind: "value", value: 1 });
});

const keys = (repo: string, revision: string): ConfigKeys => ({ repo, revision, profile: null, rows: [], warnings: [], errors: [] });

test("a late key read for another repository is dropped", () => {
  assert.equal(keysFor(keys("acme/other", "r1"), "acme/widgets"), undefined);
  assert.equal(keysFor(keys("Acme/Widgets", "r1"), "acme/widgets")?.revision, "r1");
  assert.equal(keysFor(undefined, "acme/widgets"), undefined);
});

test("the key read has one query per repository, under the configuration key that every refresh invalidates", () => {
  assert.deepEqual(configKeysKey("a/b").slice(0, 2), ["apm", "config"]);
  assert.notDeepEqual(configKeysKey("a/b"), configKeysKey("a/c"));
});

test("each shortcut opens its group", () => {
  assert.deepEqual(placeOf(null), { group: "machine", section: "board" });
  assert.deepEqual(placeOf("board"), { group: "machine", section: "board" });
  assert.deepEqual(placeOf("runs"), { group: "machine", section: "runs" });
  assert.deepEqual(placeOf("profile"), { group: "machine", section: "runs" });
  assert.deepEqual(placeOf("permissions"), { group: "machine", section: "permissions" });
  assert.equal(placeOf("repository").group, "repo");
});

test("viewFor and readsDiffer: a read for another repository is dropped; reads of one resolve agree", async () => {
  const { viewFor, readsDiffer, configViewKey } = await import("../client/settings-layout.ts");
  assert.equal(viewFor({ repo: "Acme/Tool", revision: "a" }, "acme/tool")?.revision, "a");
  assert.equal(viewFor({ repo: "acme/other", revision: "a" }, "acme/tool"), undefined);
  assert.deepEqual(configViewKey("acme/tool"), ["apm", "config", "acme/tool"]);
  assert.equal(readsDiffer({ revision: "a" }, { revision: "b" }), true);
  assert.equal(readsDiffer({ revision: "a" }, { revision: "a" }), false);
  // A read that could not resolve has an empty revision, and a read that is not there yet has nothing to compare.
  assert.equal(readsDiffer({ revision: "a" }, { revision: "" }), false);
  assert.equal(readsDiffer(undefined, { revision: "b" }), false);
});
