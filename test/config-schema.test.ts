import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { coherence, HOMES, homeOf, kitDefaults, misplacedByHome, misplacedKeys, nodeAt, notAKey, REPO_SETTINGS_KEYS, RUNTIME_ENTRY, RETIRED_KEYS, scopeOf, SCHEMA, suggest, toJsonSchema, validateHomeFile, validateRuntimeEntry, validateValue } from "../shared/config-schema.mjs";
import type { Home, SchemaNode } from "../shared/config-schema.mjs";
import { hostTimeZone } from "../shared/time-zone.mjs";
import { safeRelPath } from "../shared/safe-rel-path.mjs";

// The kit's CLI module has no type declarations; only parseConfig is needed here.
const legacyModule: string = "../workflow/lib/config.mjs";
const { parseConfig } = (await import(legacyModule)) as { parseConfig: (text: string) => { config: Record<string, unknown> } };

const ROOT = path.resolve(import.meta.dirname, "..");

test("config schema: kit defaults equal the defaults the old validator fills in", () => {
  const legacy = parseConfig("maintainers: [alice]\nlabels: []\n").config;
  const kit = kitDefaults();
  // The host zone is available only at run time.
  const report = legacy.report as { language: string; timeZone: string };
  assert.deepEqual(legacy.report, { ...kit.report as object, timeZone: hostTimeZone() });
  legacy.report = { language: report.language };
  // The old validator fills only permissions.trustedDomains (the one permissions default with no code fallback); the other permissions keys have code fallbacks.
  for (const key of Object.keys(legacy).filter((k) => !["maintainers", "labels", "permissions"].includes(k))) assert.deepEqual(kit[key], legacy[key], key);
  assert.deepEqual(legacy.permissions, { trustedDomains: (kit.permissions as { trustedDomains: string[] }).trustedDomains });
  assert.deepEqual((kit.engine as { intervalSeconds: number }).intervalSeconds, 30);
  assert.equal((kit.verifier as { timeoutMinutes: number }).timeoutMinutes, 20);
  assert.deepEqual((kit.engine as { startRetry: unknown }).startRetry, { count: 2, delaysSeconds: [30, 120] });
});

test("self-review accepts exact names and rejects paths and patterns", () => {
  for (const skill of ["team-review", "team:review"]) {
    assert.deepEqual(validateValue({ selfReview: { skill } }).errors, []);
  }
  for (const skill of ["", "..", "a/b", "team:*", null, 42]) {
    assert.ok(validateValue({ selfReview: { skill } }).errors.length);
  }
});

test("config schema: commands.test has no default; a config without commands gives an empty test command (#1850)", () => {
  assert.equal((kitDefaults().commands as { test: string }).test, "");
  assert.equal((parseConfig("maintainers: [alice]\nlabels: []\n").config.commands as { test: string }).test, "");
  const tpl = fs.readFileSync(path.join(ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  assert.match(tpl, /^ {2}test: ""$/m, "the template writes no test command");
});

test("config schema: commands.coverage is optional with no default, and its lcov path stays inside the checkout (#2942)", () => {
  assert.equal("coverage" in (kitDefaults().commands as object), false, "no default");
  assert.equal("coverage" in (parseConfig("maintainers: [alice]\nlabels: []\ncommands: {test: npm test}\n").config.commands as object), false, "an old config stays valid");
  assert.deepEqual(validateValue({ commands: { test: "npm test" } }).errors, []);
  assert.deepEqual(validateValue({ commands: { coverage: { command: "npm run coverage", lcov: "coverage/lcov.info" } } }).errors, []);
  for (const lcov of ["../lcov.info", "/tmp/lcov.info", "", "a/../../b"]) {
    assert.ok(validateValue({ commands: { coverage: { command: "c", lcov } } }).errors.length, `lcov ${JSON.stringify(lcov)}`);
  }
  // Both fields are required.
  assert.ok(validateValue({ commands: { coverage: { command: "c" } } }).errors.length);
  assert.ok(validateValue({ commands: { coverage: { lcov: "a.info" } } }).errors.length);
});

test("config schema: unknown keys are warnings with a suggestion, wrong types are errors", () => {
  const r = validateValue({ dispatch: { maxOpenIssue: 2, capacity: { implementer: "2" } }, quota: { pausePercent: 120 }, reprot: {} });
  assert.ok(r.warnings.includes("dispatch.maxOpenIssue: unknown key (did you mean dispatch.maxOpenIssues?)"), r.warnings.join());
  assert.ok(r.warnings.some((w) => w.startsWith("reprot: unknown key (did you mean report?)")));
  assert.ok(r.errors.some((e) => e.startsWith("dispatch.capacity.implementer: a whole number")));
  assert.ok(r.errors.includes("quota.pausePercent: at most 100"));
  assert.deepEqual(validateValue({ dispatch: { roles: { implementor: "claude" } } }).errors, ['dispatch.roles.implementor: "implementor" is not one of implementer, planner, verifier, reviewer, setup, follow-up (did you mean implementer?)']);
  assert.equal(suggest("zzz", ["report"]), null);
  // Open provider blocks accept adapter keys the kit does not list.
  assert.deepEqual(validateValue({ providers: { claude: { someNewKey: 1, tiers: { light: "haiku" } } } }), { errors: [], warnings: [] });
  // skillsDir and agentsDir are {user, project} as the adapters and the spec have them (a v1 apm.yml migrates).
  assert.deepEqual(validateValue({ providers: { agy: { skillsDir: { user: "~/.gemini/config/skills", project: ".agents/skills" } }, acme: { agentsDir: { user: "~/.acme/agents", project: ".acme/agents", format: "md" } } } }), { errors: [], warnings: [] });
  assert.ok(validateValue({ providers: { agy: { skillsDir: "~/.gemini/config/skills" } } }).errors.length);
});

test("config schema: merging has no hooks (preMerge, postMerge), no land policy or lander role, and the profile can replace a permission policy", () => {
  for (const key of ["preMerge", "postMerge"]) {
    assert.equal(nodeAt(key), null);
    assert.deepEqual(validateValue({ [key]: ".github/apm/x.md" }).errors, []);
    assert.match(validateValue({ [key]: ".github/apm/x.md" }).warnings.join(), new RegExp(`${key}: unknown key`));
  }
  assert.deepEqual(validateValue({ permissions: { policies: { review: ["read", "gh-read"] } } }), { errors: [], warnings: [] });
  assert.ok(validateValue({ permissions: { policies: { review: ["fly"] } } }).errors.length);
  assert.ok(validateValue({ permissions: { policies: { deploy: ["read"] } } }).errors.length);
  assert.ok(validateValue({ permissions: { policies: { land: ["read"] } } }).errors.length);
  assert.ok(validateValue({ dispatch: { capacity: { lander: 1 } } }).errors.length + validateValue({ dispatch: { capacity: { lander: 1 } } }).warnings.length);
  assert.equal(scopeOf("permissions.policies"), "policy");
});

test("config schema: scopes put repository facts and run policy in their layers", () => {
  assert.equal(scopeOf("maintainers"), "repo");
  assert.equal(scopeOf("dispatch.providers"), "policy");
  assert.equal(scopeOf("review.domains"), "repo");
  assert.equal(scopeOf("review.providers"), "policy");
  assert.equal(scopeOf("verifierMemory"), "repo");
  assert.equal(scopeOf("providers.claude.tiers.light"), "policy");
  assert.equal(nodeAt("no.such.key"), null);
  assert.deepEqual(misplacedKeys({ maintainers: [], dispatch: { provider: "claude" }, review: { domains: [], providers: [] }, verifierMemory: "docs/x.md", designSkills: { primary: "" } }, ["policy"]), ["maintainers", "review.domains", "verifierMemory"]);
});

test("config schema: coherence keeps roles and reviewers inside the allowed providers and parseOnly out of work", () => {
  const hint = "apm-flow profile drop-provider <provider> removes a provider everywhere";
  assert.deepEqual(coherence({ dispatch: { providers: ["codebuddy"], roles: { verifier: ["claude"] } }, review: { providers: ["codebuddy"] } }), [`dispatch.roles.verifier: "claude" is not in dispatch.providers (codebuddy; ${hint})`]);
  // A partial edit (roles and review providers still name the dropped provider) points at the one command that fixes it.
  const partial = coherence({ dispatch: { providers: ["codebuddy"], roles: { verifier: ["claude"] } }, review: { providers: ["claude"] } });
  assert.equal(partial.length, 2);
  for (const e of partial) assert.match(e, /profile drop-provider/);
  assert.deepEqual(coherence({ dispatch: { providers: ["agy:gemini", "claude"], roles: { implementer: ["agy:gemini", "agy"] } } }), []);
  assert.deepEqual(coherence({ dispatch: { providers: ["claude"] }, review: { providers: ["codex"] } }), [`review.providers: "codex" is not in dispatch.providers (claude; ${hint})`]);
  assert.ok(coherence({ dispatch: { provider: "old", providers: ["old"] }, providers: { old: { parseOnly: true } } })[0].includes("parseOnly"));
  // No dispatch.providers: roles may name any provider (today's behavior).
  assert.deepEqual(coherence({ dispatch: { provider: "claude", roles: { reviewer: ["codex"] } } }), []);
});

test("config schema: dispatch.maxImplementers is a warning that names apm-flow migrate; a bad value is still an error", () => {
  const r = validateValue({ dispatch: { maxImplementers: 2 } });
  assert.deepEqual(r.errors, []);
  assert.equal(r.warnings.length, 1);
  assert.match(r.warnings[0], /^dispatch\.maxImplementers: renamed to dispatch\.capacity\.implementer; .*`apm-flow migrate`/);
  assert.match(validateValue({ dispatch: { maxImplementers: "two" } }).errors[0], /^dispatch\.capacity\.implementer: a whole number/);
  assert.equal((kitDefaults().dispatch as { capacity: { implementer: number } }).capacity.implementer, 5);
});

test("config schema: submit.language is a repository default that a profile or a runtime override can replace (#2128)", () => {
  assert.equal(scopeOf("submit.language"), "any");
  assert.deepEqual(misplacedKeys({ submit: { language: "zh-CN" } }, ["policy"]), []);
  assert.deepEqual(validateValue({ submit: { language: "zh-CN" } }), { errors: [], warnings: [] });
  assert.match(validateValue({ submit: { language: "Chinese" } }).errors[0], /^submit\.language: /);
  const base = { id: "x", at: "2026-12-06T10:00:00Z", by: "alice", kind: "override", key: "submit.language", until: "2026-12-06T18:00:00Z" };
  assert.deepEqual(validateRuntimeEntry({ ...base, value: "zh-CN" }), []);
  assert.ok(validateRuntimeEntry({ ...base, value: "Chinese" }).length);
});

test("asset branch names", () => {
  assert.deepEqual([scopeOf("assetBranch"), homeOf("assetBranch"), kitDefaults().assetBranch], ["repo", "repo", "pr-assets"]);
  for (const assetBranch of ["ci/pr-assets", "A.b_2", "pr-assets"]) assert.deepEqual(validateValue({ assetBranch }).errors, []);
  for (const assetBranch of ["", "HEAD", "-x", "a..b", "a.", "a.lock/b", "a.lock", "x y", "x\n", "x?", "x#", "a//b", "a/%", null]) {
    assert.ok(validateValue({ assetBranch }).errors.length);
  }
});

test("config schema: guidance is a repository string of at most 4000 characters with no control characters but newline and tab (#2682)", () => {
  assert.deepEqual([scopeOf("guidance"), homeOf("guidance"), kitDefaults().guidance], ["repo", "repo", ""]);
  assert.deepEqual(validateValue({ guidance: "Prefer small PRs.\n\tKeep tests next to code." }), { errors: [], warnings: [] });
  assert.deepEqual(validateValue({ guidance: "x".repeat(4000) }).errors, []);
  assert.deepEqual(validateValue({ guidance: "x".repeat(4001) }).errors, ["guidance: at most 4000 characters"]);
  // The bound counts code points, as the JSON Schema maxLength does: 3000 emoji are 6000 UTF-16 units and pass.
  assert.deepEqual(validateValue({ guidance: "😀".repeat(3000) }).errors, []);
  assert.deepEqual(validateValue({ guidance: "😀".repeat(4000) }).errors, []);
  assert.deepEqual(validateValue({ guidance: "😀".repeat(4001) }).errors, ["guidance: at most 4000 characters"]);
  assert.match(validateValue({ guidance: 42 }).errors[0], /^guidance: /);
  for (const bad of ["a\u0000b", "a\u001bb", "a\rb", "a\u007fb", "a\u0085b"]) assert.deepEqual(validateValue({ guidance: bad }).errors, ["guidance: no control characters except newline and tab"], JSON.stringify(bad));
  // The JSON Schema carries the same bound and refusal.
  const prop = (toJsonSchema() as { properties: Record<string, { maxLength?: number; pattern?: string }> }).properties.guidance;
  assert.equal(prop.maxLength, 4000);
  assert.ok(new RegExp(prop.pattern!).test("a\nb\tc") && !new RegExp(prop.pattern!).test("a\u0000b"));
  // No other string key gains a bound or a control-character pattern.
  const other = Object.entries((toJsonSchema() as { properties: Record<string, { type?: string; maxLength?: number }> }).properties).filter(([k, v]) => k !== "guidance" && v.type === "string" && v.maxLength !== undefined);
  assert.deepEqual(other, []);
});

test("config schema: guidance from a profile, settings.yml or a runtime override is refused like the other repository keys (#2682)", () => {
  assert.deepEqual(misplacedKeys({ guidance: "x" }, ["policy"]), ["guidance"]);
  for (const home of ["profile", "settings"] as const) {
    assert.deepEqual(validateHomeFile({ guidance: "x" }, { home, label: "machine file" }).errors, ["machine file: guidance has its home in .github/apm/config.yml. Change it there by PR."]);
  }
  assert.deepEqual(validateHomeFile({ guidance: "x" }, { home: "repo", label: "r" }), { errors: [], warnings: [] });
  const entry = { id: "x", at: "2026-12-06T10:00:00Z", by: "alice", kind: "override", key: "guidance", value: "x", until: "2026-12-06T18:00:00Z" };
  assert.match(validateRuntimeEntry(entry)[0], /guidance.*repository fact/);
});

test("config schema: runtime entries are typed by kind", () => {
  const base = { id: "x", at: "2026-12-06T10:00:00Z", by: "alice" };
  assert.deepEqual(validateRuntimeEntry({ ...base, kind: "override", key: "dispatch.capacity.implementer", value: 1, until: "2026-12-06T18:00:00Z" }), []);
  assert.ok(validateRuntimeEntry({ ...base, kind: "override", key: "dispatch.capacity.implementer", value: "one" })[0].includes("whole number"));
  assert.ok(validateRuntimeEntry({ ...base, kind: "override", key: "dispatch.maxImplementers", value: 1 })[0].includes("apm-flow migrate"));
  assert.ok(validateRuntimeEntry({ ...base, kind: "override", key: "maintainers", value: [] })[0].includes("repository fact"));
  assert.ok(validateRuntimeEntry({ ...base, kind: "defer" }).some((e) => e.includes("issue is required")));
  assert.deepEqual(validateRuntimeEntry({ ...base, kind: "defer", issue: 3, until: { labelled: "Size:*" } }), []);
  assert.deepEqual(validateRuntimeEntry({ ...base, kind: "pause", reason: "host: CPU 95% busy (limit 85%)", cause: { kind: "host", cpuPercent: 95, cpuLimit: 85 } }), []);
  assert.deepEqual(validateValue({ ...base, kind: "pause", cause: { kind: "quota", providers: ["claude"] } }, RUNTIME_ENTRY, ["runtime"]).warnings, [], "cause is a known key");
  assert.ok(validateRuntimeEntry({ ...base, kind: "pause", cause: { kind: 5 } }).length, "a cause kind is a string");
  assert.ok(validateRuntimeEntry({ ...base, kind: "pause", until: "soon" }).some((e) => e.includes("not a time")));
  assert.ok(validateRuntimeEntry({ ...base, kind: "nope" }).length);
  // A cooldown is a provider pause with an end; the fleet hold is gone.
  assert.deepEqual(validateRuntimeEntry({ ...base, kind: "pause", provider: "agy", until: "2026-12-06T18:00:00Z" }), []);
  for (const kind of ["providerCooldown", "fleetHold"]) assert.ok(validateRuntimeEntry({ ...base, kind }).length, kind);
});

test("config schema: verification entries need paths, an artifact and one plain command (#420)", () => {
  const entry = { name: "screenshots", paths: ["client/**"], artifact: "screenshots", command: "npm run screenshots" };
  assert.deepEqual(validateValue({ verification: [entry] }), { errors: [], warnings: [] });
  assert.deepEqual(coherence({ verification: [entry] }), []);
  assert.ok(validateValue({ verification: [{ paths: ["x"], artifact: "x", command: "x" }] }).errors.length, "a name is required (#611)");
  assert.ok(validateValue({ verification: [{ ...entry, name: "Bad Name" }] }).errors.length, "a name is lowercase words and dashes");
  assert.equal(coherence({ verification: [entry, { ...entry, paths: ["y/**"] }] }).length, 1, "a duplicate name is refused");
  assert.deepEqual(coherence({ verification: [entry, { ...entry, name: "other" }] }), []);
  assert.deepEqual(validateValue({ verification: [{ ...entry, browser: true }] }), { errors: [], warnings: [] }, "browser is an optional boolean (#2459)");
  assert.ok(validateValue({ verification: [{ ...entry, browser: "yes" }] }).errors.length, "browser must be a boolean");
  assert.ok(validateValue({ verification: [{ artifact: "x", command: "x" }] }).errors.length, "paths are required");
  assert.ok(validateValue({ verification: [{ ...entry, paths: [] }] }).errors.length, "paths need an entry");
  for (const command of ["npm run a && rm -rf /", "x; y", "x | y", "x $(id)", "x > f"]) assert.equal(coherence({ verification: [{ ...entry, command }] }).length, 1, command);
});

test("safeRelPath: accepts repository-relative paths and rejects non-strings, empty, NUL, absolute, drive, dot-only, .. and .git", () => {
  for (const ok of ["deps", "build/cache", "docs/README.md", ".github/apm.yml", "docs/./board.md"]) {
    assert.equal(safeRelPath(ok), true, ok);
  }
  for (const bad of [
    null, undefined, 123, {}, "", "a\0b",
    "/abs/path", "\\abs\\path", "C:rel", "C:\\win", "d:/win",
    ".", "./", "./.", ".\\.",
    "..", "../outside", "a/../b", "a\\..\\b",
    ".git", ".git/hooks", "a/.git/config", "a\\.git\\x",
  ]) {
    assert.equal(safeRelPath(bad), false, String(bad));
  }
});

test("config schema: worktreeSeeds validates string and object entries and rejects unsafe paths (#792)", () => {
  assert.equal(scopeOf("worktreeSeeds"), "repo");
  assert.deepEqual(validateValue({ worktreeSeeds: ["deps", { path: "build/cache", lockfiles: ["lock.json"] }] }), { errors: [], warnings: [] });
  assert.deepEqual(coherence({ worktreeSeeds: ["deps", { path: "build/cache", lockfiles: ["lock.json"] }] }), []);
  assert.ok(validateValue({ worktreeSeeds: [{ lockfiles: ["lock.json"] }] }).errors.length, "path is required");
  assert.ok(validateValue({ worktreeSeeds: [""] }).errors.length, "empty string rejected");
  for (const bad of ["/abs/path", "../outside", "a/../b", ".git", ".git/hooks", "C:\\win"]) {
    assert.ok(coherence({ worktreeSeeds: [bad] }).length > 0, `string ${bad}`);
    assert.ok(coherence({ worktreeSeeds: [{ path: bad }] }).length > 0, `object.path ${bad}`);
    assert.ok(coherence({ worktreeSeeds: [{ path: "deps", lockfiles: [bad] }] }).length > 0, `lockfile ${bad}`);
  }
});

test("config schema: engine.hostLoad.testRunner is removed: reading it is one warning and no error, writing it is refused (#2271, #2375)", () => {
  assert.equal((kitDefaults().engine as { hostLoad: { testRunner?: string } }).hostLoad.testRunner, undefined);
  assert.equal((kitDefaults() as { testContainer?: unknown }).testContainer, undefined, "testContainer is absent unless the repository sets it");
  const v = validateValue({ engine: { hostLoad: { testRunner: "container" } } });
  assert.deepEqual(v.errors, []);
  assert.deepEqual(v.warnings, [RETIRED_KEYS["engine.hostLoad.testRunner"]]);
  assert.match(v.warnings[0], /testContainer/);
  assert.equal(notAKey("engine.hostLoad.testRunner"), RETIRED_KEYS["engine.hostLoad.testRunner"]);
  assert.deepEqual(validateValue({ engine: { hostLoad: { testSlots: 2 } } }).errors, [], "a config without the key stays valid");
});

test("config schema: testContainer is a repo key; image and dockerfile exclude each other; paths stay inside the repository (#2271)", () => {
  assert.equal(scopeOf("testContainer"), "repo");
  assert.equal(homeOf("testContainer.outputs"), "repo");
  const good = { testContainer: { image: "node:22", setup: "npm ci", outputs: ["coverage", "out/report.xml"] } };
  assert.deepEqual(validateValue(good), { errors: [], warnings: [] });
  assert.deepEqual(coherence(good), []);
  assert.deepEqual(coherence({ testContainer: { dockerfile: "ci/Dockerfile" } }), []);
  assert.deepEqual(coherence({}), []);
  assert.ok(coherence({ testContainer: { image: "node:22", dockerfile: "Dockerfile" } }).some((e) => e.includes("image or dockerfile")));
  for (const bad of ["/abs", "../up", "a/../b", ".git/config"]) {
    assert.ok(coherence({ testContainer: { outputs: [bad] } }).length > 0, `outputs ${bad}`);
    assert.ok(coherence({ testContainer: { dockerfile: bad } }).length > 0, `dockerfile ${bad}`);
  }
  for (const bad of ["--privileged", "--volume=/:/host", "-v", "node 22", "a\tb"]) assert.ok(coherence({ testContainer: { image: bad } }).length > 0, `image ${bad}`);
  for (const ok of ["node:22", "ghcr.io/org/img@sha256:abc", "localhost:5000/x/y:1"]) assert.deepEqual(coherence({ testContainer: { image: ok } }), [], `image ${ok}`);
  assert.ok(validateValue({ testContainer: { other: 1 } }).warnings.length, "an unknown key is a warning, as elsewhere");
  assert.ok(validateValue({ testContainer: { image: "" } }).errors.length, "an empty image is an error");
});

test("config schema: supervisor rotation keys default to 20 briefs and 12 hours, accept 0, reject non-numbers (#1064)", () => {
  const supervisor = kitDefaults().supervisor as { rotateAfterBriefs: number; rotateAfterHours: number };
  assert.deepEqual([supervisor.rotateAfterBriefs, supervisor.rotateAfterHours], [20, 12]);
  assert.deepEqual(validateValue({ supervisor: { rotateAfterBriefs: 0, rotateAfterHours: 0.5 } }), { errors: [], warnings: [] });
  assert.equal(validateValue({ supervisor: { rotateAfterBriefs: "5", rotateAfterHours: "soon" } }).errors.length, 2);
});

test("config schema: permissions.loopbackPorts defaults to [] and rejects out-of-range or reserved ports (#2109)", () => {
  const perms = kitDefaults().permissions as { loopbackPorts: number[] };
  assert.deepEqual(perms.loopbackPorts, []);
  assert.deepEqual(validateValue({ permissions: { loopbackPorts: [3000, 5173] } }), { errors: [], warnings: [] });
  assert.deepEqual(coherence({ permissions: { loopbackPorts: [3000, 5173] } }, {}), []);
  for (const bad of [0, -1, 65536, 70000]) {
    assert.ok(validateValue({ permissions: { loopbackPorts: [bad] } }).errors.length > 0, `validate ${bad}`);
    const errs = coherence({ permissions: { loopbackPorts: [bad] } }, {});
    assert.ok(errs.some((e) => e.includes(String(bad))), `coherence names out-of-range port ${bad}: ${errs.join("; ")}`);
  }
  for (const reserved of [6767, 8790, 8787]) {
    const errs = coherence({ permissions: { loopbackPorts: [reserved] } }, {});
    assert.ok(errs.some((e) => e.includes(String(reserved)) && /reserved/i.test(e)), `coherence refuses reserved port ${reserved}: ${errs.join("; ")}`);
  }
  const paseoErrs = coherence({ permissions: { loopbackPorts: [7000] } }, { PASEO_LISTEN: "127.0.0.1:7000" });
  assert.ok(paseoErrs.some((e) => e.includes("7000") && /reserved/i.test(e)), `coherence refuses PASEO_LISTEN port: ${paseoErrs.join("; ")}`);
});

test("repeatedAllows has an independent threshold and window", () => {
  assert.partialDeepStrictEqual(kitDefaults().permissions, { repeatedAllows: { threshold: 3, window: "24h" } });
  assert.deepEqual(validateValue({ permissions: { repeatedAllows: { window: null } } }).errors, []);
  assert.ok(validateValue({ permissions: { repeatedAllows: { threshold: 0 } } }).errors.length);
});

test("config schema: workflow/spec/config.schema.json is generated from the schema", () => {
  const file = JSON.parse(fs.readFileSync(path.join(ROOT, "workflow", "spec", "config.schema.json"), "utf8")) as { properties: Record<string, Record<string, unknown>> };
  assert.deepEqual(file, toJsonSchema(), "regenerate workflow/spec/config.schema.json from toJsonSchema()");
  assert.equal(file.properties.maintainers["x-apm-scope"], "repo");
  assert.equal(file.properties.maintainers["x-apm-home"], "repo");
  assert.equal(file.properties.notify["x-apm-home"], "settings");
  assert.equal(file.properties.review["x-apm-home"], undefined);
  assert.equal(SCHEMA.t, "object");
});

// A copy of the table in section P2 of workflow/spec/config.md. A leaf takes the row with the longest matching prefix.
const P2: Record<string, Home> = {
  maintainers: "repo", labels: "repo", issueTypes: "repo", commands: "repo", checks: "repo", verification: "repo",
  docSkills: "repo", docPaths: "repo", designSkills: "repo", selfReview: "repo", coreContracts: "repo", submit: "repo", intake: "repo",
  assetBranch: "repo", branchPrefix: "repo", worktreeDir: "repo", worktreeSeeds: "repo", testContainer: "repo", dependsPattern: "repo", nativeStatus: "repo",
  approveCommand: "repo", board: "repo", verifierMemory: "repo", agentPrefix: "repo", guidance: "repo",
  handoverPreflight: "repo", skillPreflight: "repo", promptLayoutExperiment: "repo",
  handoverRulesExperiment: "repo",
  "review.domains": "repo", "review.criticalPaths": "repo", "review.providers": "profile", "review.maxReviewers": "profile",
  dispatch: "profile", "dispatch.backlog.exclude": "repo", "dispatch.permissionMode": "settings", "dispatch.nonBlocking": "settings",
  balancer: "profile",
  identity: "settings", appSlug: "settings", notify: "settings", notifications: "settings", report: "settings",
  engine: "settings", state: "settings", supervisor: "settings", stats: "settings", quota: "settings",
  providers: "settings", "providers.<name>.models": "profile", "providers.<name>.roles": "profile", "providers.<name>.efforts": "profile",
  "providers.<name>.pools.<pool>.models": "profile", "providers.<name>.pools.<pool>.roles": "profile", "providers.<name>.pools.<pool>.efforts": "profile",
  schedule: "settings", followUps: "settings", verifier: "settings", mcp: "settings",
  "permissions.rules": "repo", "permissions.trustedDomains": "repo", "permissions.readable": "settings", "permissions.loopbackPorts": "settings",
  "permissions.policies": "settings", "permissions.askTimeout": "settings", "permissions.askTimeoutFatal": "settings",
  "permissions.repeatedDenials": "settings", "permissions.repeatedAllows": "settings",
};

// Every leaf of the schema as { path, home }: map values and provider pools included; a list is one leaf.
function leaves(n: SchemaNode, at: string[] = [], inherited?: Home): { path: string; home?: Home }[] {
  const home = n.home ?? inherited;
  if (n.t === "union") return (n.variants ?? []).filter((v) => v.t === "object" || v.t === "map").flatMap((v) => leaves(v, at, home));
  if (n.t === "object" && n.fields) return Object.entries(n.fields).flatMap(([k, f]) => leaves(f, [...at, k], home));
  if (n.t === "map" && n.values) {
    const name = { pools: "<pool>", providers: "<name>" }[at.at(-1) ?? ""] ?? "<key>";
    return leaves(n.values as unknown as SchemaNode, [...at, name], home);
  }
  return [{ path: at.join("."), home }];
}
const p2Home = (leaf: string): Home | undefined => {
  const parts = leaf.split(".");
  for (let i = parts.length; i > 0; i--) {
    const h = P2[parts.slice(0, i).join(".")];
    if (h) return h;
  }
  return undefined;
};

test("config schema: every leaf has the home of the P2 table (#2234)", () => {
  const all = leaves(SCHEMA);
  assert.ok(all.length > 100);
  for (const leaf of all) {
    assert.ok(leaf.home, `${leaf.path} has no home`);
    assert.equal(leaf.home, p2Home(leaf.path), `${leaf.path}: home differs from the P2 table`);
  }
  assert.ok(all.some((l) => l.path === "providers.<name>.pools.<pool>.efforts.<key>"));
  assert.ok(all.some((l) => l.path === "dispatch.backlog.exclude"));
});

test("config schema: homeOf follows the nearest ancestor; review and permissions have none of their own (#2234)", () => {
  assert.deepEqual([HOMES, homeOf("review"), homeOf("permissions")], [["repo", "settings", "profile"], undefined, undefined]);
  assert.equal(homeOf("review.domains"), "repo");
  assert.equal(homeOf("dispatch.capacity.implementer"), "profile");
  assert.equal(homeOf("dispatch.backlog.exclude"), "repo");
  assert.equal(homeOf("dispatch.nonBlocking.waitMinutes"), "settings");
  assert.equal(homeOf("providers.claude.command"), "settings");
  assert.equal(homeOf("providers.claude.efforts.high"), "profile");
  assert.equal(homeOf("providers.claude.pools.fast.models"), "profile");
  assert.equal(homeOf("providers.claude.pools.fast.tiers"), "settings");
  assert.equal(homeOf("docSkills.en"), "repo");
  assert.equal(homeOf("no.such.key"), undefined);
  assert.equal(scopeOf("docSkills"), "any");
});

test("config schema: misplacedByHome walks into mixed parents and provider pools (#2234)", () => {
  const mixed = { dispatch: { providers: ["codex"], permissionMode: "auto", nonBlocking: { enabled: true }, backlog: { enabled: true, exclude: ["x"] } }, review: { providers: [], domains: [] }, permissions: { rules: {}, readable: [] } };
  assert.deepEqual(misplacedByHome(mixed, "profile"), ["dispatch.permissionMode", "dispatch.nonBlocking", "dispatch.backlog.exclude", "review.domains", "permissions.rules", "permissions.readable"]);
  assert.deepEqual(misplacedByHome(mixed, "repo"), ["dispatch.providers", "dispatch.permissionMode", "dispatch.nonBlocking", "dispatch.backlog.enabled", "review.providers", "permissions.readable"]);
  const pools = { providers: { claude: { models: { M: "x" }, command: ["claude"], pools: { fast: { models: {}, efforts: {}, quotaGroup: "a" } } } } };
  assert.deepEqual(misplacedByHome(pools, "profile"), ["providers.claude.command", "providers.claude.pools.fast.quotaGroup"]);
  assert.deepEqual(misplacedByHome(pools, "settings"), ["providers.claude.models", "providers.claude.pools.fast.models", "providers.claude.pools.fast.efforts"]);
  assert.deepEqual(misplacedByHome({ unknownKey: 1 }, "repo"), []);
});

test("config schema: validateHomeFile names the file, the key, the home file and the writer (#2234)", () => {
  const inProfile = validateHomeFile({ docSkills: { en: "asd-ste100" }, notify: ["x"], dispatch: { capacity: { implementer: 2 } } }, { home: "profile", label: "profile top3" });
  assert.deepEqual(inProfile.errors, [
    "profile top3: docSkills has its home in .github/apm/config.yml. Change it there by PR.",
    "profile top3: notify has its home in settings.yml. Use apm-flow settings set notify <value>.",
  ]);
  const inRepo = validateHomeFile({ maintainers: ["a"], dispatch: { providers: ["codex"] }, quota: { enabled: true }, review: { domains: [], maxReviewers: 2 } }, { home: "repo", label: ".github/apm/config.yml" });
  assert.deepEqual(inRepo.errors, [
    ".github/apm/config.yml: dispatch.providers has its home in a machine profile. Use apm-flow profile set dispatch.providers <value>.",
    ".github/apm/config.yml: quota has its home in settings.yml. Use apm-flow settings set quota <value>.",
    ".github/apm/config.yml: review.maxReviewers has its home in a machine profile. Use apm-flow profile set review.maxReviewers <value>.",
  ]);
  const inSettings = validateHomeFile({ notify: ["x"], providers: { claude: { command: ["c"], models: {} } }, verifierMemory: "x" }, { home: "settings", label: "settings.yml" });
  assert.deepEqual(inSettings.errors, [
    "settings.yml: providers.claude.models has its home in a machine profile. Use apm-flow profile set providers.claude.models <value>.",
    "settings.yml: verifierMemory has its home in .github/apm/config.yml. Change it there by PR.",
  ]);
  assert.deepEqual(validateHomeFile({ maintainers: ["a"], review: { domains: [] } }, { home: "repo", label: "r" }), { errors: [], warnings: [] });
  assert.match(validateHomeFile({ maintainers: "a" }, { home: "repo", label: "r" }).errors[0], /^r: maintainers: a list/);
  assert.match(validateHomeFile([], { home: "repo", label: "r" }).errors[0], /^r: a mapping/);
});

test("config schema: settings.yml accepts profiles and repos with the P4 allowlist only (#2234)", () => {
  const label = "settings.yml";
  const allowed: Record<string, unknown> = {
    identity: "app", appSlug: "x", notifications: { mergeWindow: "5m" },
    engine: { intervalSeconds: 60, minTickGapSeconds: 1, slowTickSeconds: 90, cleanupArchivesPerTick: 2, startRetry: { count: 1 }, transportFault: { failures: 2 } },
    verifier: { timeoutMinutes: 30 }, schedule: { jobs: ["report"] }, followUps: { schedule: false }, state: { keepDays: 60 },
    dispatch: { nonBlocking: { enabled: true } },
    permissions: { readable: ["/x"], loopbackPorts: [3000], policies: { read: ["read"] } },
  };
  const ok = validateHomeFile({ profiles: { default: "top3", repos: { "o/r": "frugal" } }, repos: { "o/r": allowed } }, { home: "settings", label });
  assert.deepEqual(ok, { errors: [], warnings: [] });
  for (const [key, value] of [["providers", { claude: {} }], ["quota", { enabled: true }], ["stats", { prices: {} }], ["notify", ["x"]], ["engine", { hostLoad: { enabled: false } }], ["supervisor", { provider: "x" }], ["report", { language: "en" }], ["state", { other: 1 }], ["dispatch", { permissionMode: "auto" }], ["permissions", { askTimeout: "1m" }], ["maintainers", ["a"]]] as const) {
    const bad = validateHomeFile({ repos: { "o/r": { [key]: value } } }, { home: "settings", label });
    const named = key === "engine" ? "engine.hostLoad" : key === "state" ? "state.other" : key === "dispatch" ? "dispatch.permissionMode" : key === "permissions" ? "permissions.askTimeout" : key;
    assert.ok(bad.errors.some((e) => e.startsWith(`${label}: repos.o/r.${named} is not a key that a repository can change`)), `${key}: ${bad.errors.join(" | ")}`);
  }
  assert.ok(validateHomeFile({ repos: { "o/r": { engine: { intervalSeconds: "x" } } } }, { home: "settings", label }).errors.some((e) => e.startsWith("settings.yml: repos.o/r: ")));
  assert.ok(validateHomeFile({ repos: { notARepo: {} } }, { home: "settings", label }).errors.length);
  assert.ok(validateHomeFile({ profiles: { repos: { "o/r": "" } } }, { home: "settings", label }).errors.length);
  for (const home of ["repo", "profile"] as const) {
    const bad = validateHomeFile({ profiles: { default: "a" }, repos: {} }, { home, label: "f" });
    assert.deepEqual(bad.errors, [
      "f: profiles has its home in settings.yml. Use apm-flow profile use <name>.",
      "f: repos has its home in settings.yml. Use apm-flow settings set repos.<owner/repo>.<key> <value>.",
    ]);
  }
  assert.deepEqual(REPO_SETTINGS_KEYS.filter((k) => !nodeAt(k)), []);
  assert.ok(REPO_SETTINGS_KEYS.every((k) => homeOf(k) === "settings" || k === "dispatch.nonBlocking"));
});

test("config schema: the home attribute leaves the legacy scope behavior as it was (#2234)", () => {
  assert.deepEqual(misplacedKeys({ maintainers: [], dispatch: { provider: "claude" }, quota: {}, review: { domains: [], providers: [] }, docSkills: {} }, ["policy"]), ["maintainers", "review.domains"]);
  assert.equal(scopeOf("quota.enabled"), "policy");
  assert.equal(scopeOf("submit.language"), "any");
  assert.ok(validateRuntimeEntry({ id: "a", kind: "override", at: "t", by: "x", key: "maintainers", value: [] }).some((e) => /repository fact/.test(e)));
  assert.deepEqual(validateRuntimeEntry({ id: "a", kind: "override", at: "t", by: "x", key: "docSkills.en", value: "s" }), []);
});

test("config schema: intake.duplicateTitle defaults to warn, accepts warn/error/off, and stays repo-scoped", () => {
  assert.equal(scopeOf("intake.duplicateTitle"), "repo");
  assert.equal(homeOf("intake.duplicateTitle"), "repo");
  assert.equal((kitDefaults().intake as { duplicateTitle: string }).duplicateTitle, "warn");
  for (const mode of ["warn", "error", "off"]) {
    assert.deepEqual(validateValue({ intake: { duplicateTitle: mode } }), { errors: [], warnings: [] });
  }
  assert.ok(validateValue({ intake: { duplicateTitle: "strict" } }).errors.length > 0);
  const parsed = parseConfig("maintainers: [alice]\nlabels: []\n").config as { intake: { duplicateTitle: string } };
  assert.equal(parsed.intake.duplicateTitle, "warn");
});

test("idle snapshot limits require positive integers in settings", () => {
  for (const key of ["snapshotIdleWebhookMaxSeconds", "snapshotIdleNoWebhookMaxSeconds"]) {
    const path = "engine." + key;
    assert.equal(scopeOf(path), "policy");
    assert.equal(homeOf(path), "settings");
    assert.ok(REPO_SETTINGS_KEYS.includes(path));
    const data = { engine: { [key]: 1 } };
    assert.deepEqual(validateValue(data).errors, []);
    for (const home of ["profile", "repo"] as const) {
      assert.ok(validateHomeFile(data, { home, label: home }).errors.length);
    }
    for (const value of [0, -1, 1.5, "1", true]) {
      assert.ok(validateValue({ engine: { [key]: value } }).errors.length);
    }
  }
});

test("legacy parsing fills each missing idle limit independently", () => {
  for (const [input, expected] of [
    [{}, [3600, 600]],
    [{ snapshotIdleWebhookMaxSeconds: 1 }, [1, 600]],
    [{ snapshotIdleNoWebhookMaxSeconds: 1 }, [3600, 1]],
  ] as const) {
    const { config } = parseConfig(JSON.stringify({ maintainers: ["alice"], labels: [], engine: input }));
    const engine = config.engine as Record<string, number>;
    assert.deepEqual([engine.snapshotIdleWebhookMaxSeconds, engine.snapshotIdleNoWebhookMaxSeconds], expected);
  }
});

test("coreContracts: repo-home lists of nonempty globs with empty defaults (#2835 AC-1)", () => {
  assert.equal(scopeOf("coreContracts"), "repo");
  assert.equal(homeOf("coreContracts"), "repo");
  assert.equal(homeOf("coreContracts.paths"), "repo");
  assert.equal(homeOf("coreContracts.tests"), "repo");
  assert.deepEqual(kitDefaults().coreContracts, { paths: [], tests: [] });

  assert.deepEqual(validateValue({ coreContracts: { paths: ["src/auth/**"], tests: ["specs/**/*.spec.ts"] } }).errors, []);
  assert.deepEqual(validateValue({ coreContracts: { paths: ["src/auth/**"] } }).errors, []);
  assert.deepEqual(validateValue({ coreContracts: { tests: ["specs/**/*.spec.ts"] } }).errors, []);
  assert.deepEqual(validateValue({ coreContracts: {} }).errors, []);

  for (const home of ["profile", "settings"] as const) {
    assert.ok(validateHomeFile({ coreContracts: { paths: ["a.ts"] } }, { home, label: home }).errors.length);
  }

  for (const bad of [
    { coreContracts: "bad" },
    { coreContracts: null },
    { coreContracts: { paths: "src/**" } },
    { coreContracts: { paths: [""] } },
    { coreContracts: { paths: ["   "] } },
    { coreContracts: { paths: [123] } },
    { coreContracts: { tests: "test/**" } },
    { coreContracts: { tests: [""] } },
    { coreContracts: { tests: ["\t"] } },
  ]) {
    assert.ok(validateValue(bad).errors.length > 0, `validateValue should reject ${JSON.stringify(bad)}`);
    const parsed = parseConfig(JSON.stringify({ maintainers: ["alice"], labels: [], ...bad })) as { config: Record<string, unknown>; errors: string[] };
    assert.ok(parsed.errors.some((e: string) => e.startsWith("coreContracts")), `parseConfig should reject ${JSON.stringify(bad)}`);
  }

  const omitted = parseConfig(JSON.stringify({ maintainers: ["alice"], labels: [] }));
  assert.deepEqual(omitted.config?.coreContracts, { paths: [], tests: [] });
  const pathsOnly = parseConfig(JSON.stringify({ maintainers: ["alice"], labels: [], coreContracts: { paths: ["a.mjs"] } }));
  assert.deepEqual(pathsOnly.config?.coreContracts, { paths: ["a.mjs"], tests: [] });
  const testsOnly = parseConfig(JSON.stringify({ maintainers: ["alice"], labels: [], coreContracts: { tests: ["specs/**/*.ts"] } }));
  assert.deepEqual(testsOnly.config?.coreContracts, { paths: [], tests: ["specs/**/*.ts"] });
});

test("config schema: docPaths accepts repository-relative globs, defaults to common docs, and stays repo-only (AC-1)", () => {
  assert.equal(scopeOf("docPaths"), "repo");
  assert.equal(homeOf("docPaths"), "repo");
  assert.deepEqual(kitDefaults().docPaths, ["docs/**", "README*", "CONTRIBUTING*"]);
  assert.deepEqual(validateValue({ docPaths: [] }), { errors: [], warnings: [] });
  assert.deepEqual(validateValue({ docPaths: ["handbook/**", "[Rr][Ee][Aa][Dd][Mm][Ee]*", "skills/*/SKILL.md"] }), { errors: [], warnings: [] });
  for (const bad of ["", "   ", "/abs/**", "../escape/**", "docs/../x.md", ".git/**", ".", "C:\\docs\\**"]) {
    assert.ok(validateValue({ docPaths: [bad] }).errors.length > 0, `expected error for ${JSON.stringify(bad)}`);
  }
  assert.ok(validateValue({ docPaths: "docs/**" }).errors.length > 0);
  assert.ok(validateValue({ docPaths: [42] }).errors.length > 0);
  for (const home of ["profile", "settings"] as const) {
    assert.ok(validateHomeFile({ docPaths: ["docs/**"] }, { home, label: home }).errors.some((e) => e.includes("docPaths") && e.includes(".github/apm/config.yml")));
  }
  assert.deepEqual(misplacedKeys({ docPaths: ["docs/**"] }, ["policy"]), ["docPaths"]);
  assert.ok(validateRuntimeEntry({ id: "a", kind: "override", at: "t", by: "x", key: "docPaths", value: [] }).some((e) => /repository fact/.test(e)));
});
