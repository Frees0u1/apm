// The Settings layout (client/settings-layout.ts): levels, machine layers, change paths, secrets and the repository check.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ConfigKeyRow, ConfigKeys } from "../shared/panel.ts";
import en from "../client/i18n/catalogs/en.ts";
import zhCN from "../client/i18n/catalogs/zh-CN.ts";
import { createI18n } from "../client/i18n/index.ts";
import { formatReadOnlyValue, groupLevelRows, groupOfKey, groupTipContent, keyLabel, rowNote, sourceBadgeText } from "../client/settings-keys.ts";
import { changePathOf, configKeysKey, keysFor, machineGroups, machineLayerOf, placeOf, rowFile, rowsOfLevel, shownValue, uniqueRows } from "../client/settings-layout.ts";

const row = (over: Partial<ConfigKeyRow> & { key: string }): ConfigKeyRow => ({
  value: 1, level: "machine", layer: "settings", file: "settings.yml", keyPath: over.key, home: "settings", change: "board", ...over,
});
test("Repository includes kit defaults by home and shows the repository file", () => {
  const names = ["docPaths", "selfReview.skill", "assetBranch", "coreContracts.paths", "coreContracts.tests", "verification"];
  const defaults = names.map((key) => row({ key, home: "repo", level: "kit", layer: "kit", file: "kit", change: "pr" }));
  const machine = row({ key: "override", home: "repo" });
  assert.deepEqual(rowsOfLevel([...defaults, machine], "repo"), defaults);
  assert.deepEqual(rowsOfLevel(defaults, "kit"), []);
  assert.deepEqual(rowsOfLevel([machine], "machine"), [machine]);
  for (const file of [".github/apm/config.yml", ".github/apm.example.yml", "origin/main@123456789abc:.github/apm/config.yml"]) {
    assert.equal(rowFile(defaults[0], file), file);
    assert.equal(rowFile(row({ key: "testContainer.image", level: "repo", layer: "repo", home: "repo", note: "not set" }), file), file);
    assert.equal(rowFile(machine, file), machine.file);
  }
  assert.equal(rowFile(defaults[0]), "kit");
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

test("a write refreshes the configuration, the rule lists and the key list of its repository (review finding 1)", async () => {
  const { writeRefreshKeys, configKeysKey: keysKey, configViewKey, permissionsKey } = await import("../client/settings-layout.ts");
  const list = writeRefreshKeys("acme/tool");
  assert.deepEqual(list, [configViewKey("acme/tool"), permissionsKey("acme/tool"), keysKey("acme/tool")]);
  // A key invalidates a read when it is a prefix of the read's key: the key list is not under the configuration key of the repository.
  const under = (prefix: readonly unknown[], key: readonly unknown[]) => prefix.every((p, i) => key[i] === p);
  assert.equal(under(["apm", "config", "acme/tool"], keysKey("acme/tool")), false);
  assert.equal(list.some((k) => under(k, keysKey("acme/tool"))), true);
});

test("keyProblems: the errors of the read come first, a failed refresh only while rows show (review finding 3)", async () => {
  const { keyProblems } = await import("../client/settings-layout.ts");
  const withErrors = { ...keys("acme/tool", "r1"), errors: ["run apm-flow migrate"] };
  assert.deepEqual(keyProblems(withErrors, "refresh failed"), ["run apm-flow migrate", "refresh failed"]);
  assert.deepEqual(keyProblems(keys("acme/tool", "r1"), null), []);
  // With no cached list, the load error shows through the error row of the list, so a refresh text alone adds nothing.
  assert.deepEqual(keyProblems(undefined, "refresh failed"), []);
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

test("Sources rows (including change: hand) have no write controls in SettingsLevels", () => {
  const src = readFileSync(new URL("../client/SettingsLevels.tsx", import.meta.url), "utf8");
  const keyRow = src.slice(src.indexOf("function KeyRow("), src.indexOf("function Pill("));
  assert.doesNotMatch(keyRow, /\b(Btn|Switch|TextInput|onPress|onChangeText)\b/);
  const summaryRow = src.slice(src.indexOf("function SummaryRow("), src.indexOf("function LevelHeader("));
  assert.ok(summaryRow.length > 0, "SummaryRow exists");
  assert.doesNotMatch(summaryRow, /\b(Btn|Switch|TextInput|onPress|onChangeText)\b/);
});

test("groupLevelRows groups Repository and Kit keys by purpose and routes unknown keys to Other", () => {
  const sample: ConfigKeyRow[] = [
    row({ key: "brandNewKey.alpha", level: "repo", layer: "repo", home: "repo", change: "pr" }),
    row({ key: "assetBranch", value: "pr-assets", level: "kit", layer: "kit", home: "repo", change: "pr" }),
    row({ key: "coreContracts.tests", value: [], level: "kit", layer: "kit", home: "repo", change: "pr" }),
    row({ key: "maintainers", value: ["alice"], level: "repo", layer: "repo", home: "repo", change: "pr" }),
    row({ key: "coreContracts.paths", value: [], level: "kit", layer: "kit", home: "repo", change: "pr" }),
    row({ key: "selfReview.skill", value: "ponytail-review", level: "kit", layer: "kit", home: "repo", change: "pr" }),
    row({ key: "docPaths", value: ["docs/**"], level: "kit", layer: "kit", home: "repo", change: "pr" }),
    row({ key: "verification", value: [], level: "kit", layer: "kit", home: "repo", change: "pr" }),
    row({ key: "testContainer.image", value: null, level: "repo", layer: "repo", home: "repo", change: "pr", note: "not set" }),
  ];
  const groups = groupLevelRows(sample);
  assert.deepEqual(
    groups.map((g) => [g.id, g.rows.map((r) => r.key)]),
    [
      ["people", ["maintainers"]],
      ["review", ["selfReview.skill"]],
      ["docs", ["docPaths"]],
      ["contracts", ["coreContracts.tests", "coreContracts.paths"]],
      ["verification", ["verification"]],
      ["testContainer", ["testContainer.image"]],
      ["assets", ["assetBranch"]],
      ["other", ["brandNewKey.alpha"]],
    ],
  );
  assert.equal(groupOfKey("checks.typecheck"), "verification");
  assert.equal(groupOfKey("docSkills.zh"), "docs");
  assert.equal(groupOfKey("permissions.rules.implementer"), "permissions");
  assert.equal(groupOfKey("unmappedFutureKey"), "other");
});

test("bare map keys group into their purpose group with localized labels in en and zh-CN", () => {
  const i18n = createI18n([en, zhCN]);
  assert.equal(groupOfKey("checks"), "verification");
  assert.equal(groupOfKey("docSkills"), "docs");
  assert.equal(groupOfKey("permissions.rules"), "permissions");
  assert.equal(keyLabel("checks", i18n.t), "Repository checks");
  assert.equal(keyLabel("docSkills", i18n.t), "Document writing skills");
  assert.equal(keyLabel("permissions.rules", i18n.t), "Permission rules");

  i18n.setLanguage("zh-CN");
  assert.equal(keyLabel("checks", i18n.t), "仓库检查");
  assert.equal(keyLabel("docSkills", i18n.t), "文档写作技能");
  assert.equal(keyLabel("permissions.rules", i18n.t), "权限规则");
});

test("groupTipContent and keyLabel localize in en and zh-CN including dynamic keys and Other group", () => {
  const i18n = createI18n([en, zhCN]);
  const repoTipEn = groupTipContent("contracts", "repo", ".github/apm/config.yml", i18n.t);
  assert.equal(repoTipEn.title, "Contracts");
  assert.equal(repoTipEn.rows.length, 2);
  assert.match(repoTipEn.rows[1][1], /\.github\/apm\/config\.yml/);

  const otherTipEn = groupTipContent("other", "kit", undefined, i18n.t);
  assert.equal(otherTipEn.title, "Other");
  assert.equal(otherTipEn.rows.length, 2);
  assert.doesNotMatch(otherTipEn.rows[1][1], /Override in This machine/);
  assert.match(otherTipEn.rows[1][1], /no change path/i);

  assert.equal(keyLabel("coreContracts.paths", i18n.t), "Core contract paths");
  assert.equal(keyLabel("checks.lint", i18n.t), "Check: lint");
  assert.equal(keyLabel("docSkills.en", i18n.t), "Writing skill (en)");
  assert.equal(keyLabel("permissions.rules.implementer", i18n.t), "Permission rules (implementer)");
  assert.equal(keyLabel("custom.futureFlag", i18n.t), "Future flag");

  i18n.setLanguage("zh-CN");
  const repoTipZh = groupTipContent("contracts", "repo", ".github/apm/config.yml", i18n.t);
  assert.equal(repoTipZh.title, "核心契约");
  assert.match(repoTipZh.rows[1][1], /PR/);
  assert.equal(keyLabel("coreContracts.paths", i18n.t), "核心契约路径");
  assert.equal(keyLabel("checks.lint", i18n.t), "检查：lint");
  assert.equal(keyLabel("docSkills.zh", i18n.t), "写作技能（zh）");
  assert.equal(keyLabel("permissions.rules.implementer", i18n.t), "权限规则（implementer）");
});

test("sourceBadgeText uses one language matching report.language", () => {
  const i18n = createI18n([en, zhCN]);
  assert.equal(sourceBadgeText({ level: "repo", layer: "repo" }, i18n.t), "Repository");
  assert.equal(sourceBadgeText({ level: "kit", layer: "kit" }, i18n.t), "Kit default");

  i18n.setLanguage("zh-CN");
  const repoBadge = sourceBadgeText({ level: "repo", layer: "repo" }, i18n.t);
  const kitBadge = sourceBadgeText({ level: "kit", layer: "kit" }, i18n.t);
  assert.equal(repoBadge, "仓库");
  assert.equal(kitBadge, "套件默认");
  assert.doesNotMatch(repoBadge, /[A-Za-z]/);
  assert.doesNotMatch(kitBadge, /[A-Za-z]/);
});

test("formatReadOnlyValue formats lists, empty values, objects, booleans, and redacted secrets without raw JSON", () => {
  const i18n = createI18n([en, zhCN]);
  // Secrets always redact first and never leak values.
  assert.deepEqual(
    formatReadOnlyValue({ key: "mcp.servers.x.env[0]", value: "SECRET_TOKEN", secret: "set" }, i18n.t),
    { kind: "secret", state: "set", text: "Set" },
  );
  assert.deepEqual(
    formatReadOnlyValue({ key: "mcp.servers.x.env[0]", value: "SECRET_TOKEN", secret: "not set" }, i18n.t),
    { kind: "secret", state: "not set", text: "Not set" },
  );
  // Empty and unset values render as localized None.
  for (const empty of [null, undefined, "", "   ", [], {}]) {
    assert.deepEqual(formatReadOnlyValue({ key: "docPaths", value: empty }, i18n.t), { kind: "none", text: "None" });
  }
  // Short string lists render as chips without JSON quotes or brackets.
  assert.deepEqual(
    formatReadOnlyValue({ key: "docPaths", value: ["docs/**", "README*"] }, i18n.t),
    { kind: "chips", items: ["docs/**", "README*"], mono: true },
  );
  // Object lists render as readable lines without JSON braces or dropped fields.
  assert.deepEqual(
    formatReadOnlyValue({ key: "verification", value: [{ name: "screenshots", paths: ["client/**"], command: "npm run screenshots" }] }, i18n.t),
    { kind: "lines", items: ["screenshots (client/**) · command: npm run screenshots"] },
  );
  assert.deepEqual(
    formatReadOnlyValue({
      key: "labels",
      value: [{ name: "Backlog", group: "state", color: "cfd3d7", description: "OK to schedule", aliases: ["Icebox"] }],
    }, i18n.t),
    { kind: "lines", items: ["Backlog (state) · color: cfd3d7 · description: OK to schedule · aliases: Icebox"] },
  );
  assert.deepEqual(
    formatReadOnlyValue({
      key: "review.domains",
      value: [{ name: "frontend", paths: ["client/**"], focus: "UI and a11y" }],
    }, i18n.t),
    { kind: "lines", items: ["frontend (client/**) · focus: UI and a11y"] },
  );
  assert.deepEqual(
    formatReadOnlyValue({ key: "worktreeSeeds", value: [{ path: "node_modules", lockfiles: ["package-lock.json"] }] }, i18n.t),
    { kind: "lines", items: ["node_modules (package-lock.json)"] },
  );
  // Booleans and plain objects render without raw JSON.
  assert.deepEqual(formatReadOnlyValue({ key: "selfReview.enabled", value: true }, i18n.t), { kind: "text", text: "On" });
  assert.deepEqual(formatReadOnlyValue({ key: "selfReview.enabled", value: false }, i18n.t), { kind: "text", text: "Off" });
  assert.deepEqual(formatReadOnlyValue({ key: "notifications.quietHours", value: { from: "22:00", to: "08:00" } }, i18n.t), {
    kind: "lines",
    items: ["from: 22:00", "to: 08:00"],
  });
  assert.equal(rowNote({ note: "not set" }), null);
  assert.equal(rowNote({ note: '"@owner" in the file' }), '"@owner" in the file');

  i18n.setLanguage("zh-CN");
  assert.deepEqual(formatReadOnlyValue({ key: "docPaths", value: [] }, i18n.t), { kind: "none", text: "无" });
  assert.deepEqual(formatReadOnlyValue({ key: "mcp.servers.x.env[0]", value: "SECRET_TOKEN", secret: "set" }, i18n.t), {
    kind: "secret", state: "set", text: "已设置",
  });
  assert.deepEqual(formatReadOnlyValue({ key: "selfReview.enabled", value: true }, i18n.t), { kind: "text", text: "开启" });
});
