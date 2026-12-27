import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { coherence, kitDefaults, misplacedKeys, nodeAt, scopeOf, SCHEMA, suggest, toJsonSchema, validateRuntimeEntry, validateValue } from "../shared/config-schema.mjs";
import { safeRelPath } from "../shared/safe-rel-path.mjs";

// The kit's CLI module has no type declarations; only parseConfig is needed here.
const legacyModule: string = "../workflow/lib/config.mjs";
const { parseConfig } = (await import(legacyModule)) as { parseConfig: (text: string) => { config: Record<string, unknown> } };

const ROOT = path.resolve(import.meta.dirname, "..");

test("config schema: kit defaults equal the defaults the old validator fills in", () => {
  const legacy = parseConfig("maintainers: [alice]\nlabels: []\n").config;
  const kit = kitDefaults();
  // The old validator fills only permissions.trustedDomains (the one permissions default with no code fallback, #2135); the other permissions keys have code fallbacks.
  for (const key of Object.keys(legacy).filter((k) => !["maintainers", "labels", "permissions"].includes(k))) assert.deepEqual(kit[key], legacy[key], key);
  assert.deepEqual(legacy.permissions, { trustedDomains: (kit.permissions as { trustedDomains: string[] }).trustedDomains });
  assert.deepEqual((kit.engine as { intervalSeconds: number }).intervalSeconds, 30);
  assert.equal((kit.verifier as { timeoutMinutes: number }).timeoutMinutes, 20);
  assert.deepEqual((kit.engine as { startRetry: unknown }).startRetry, { count: 2, delaysSeconds: [30, 120] });
});

test("config schema: commands.test has no default; a config without commands gives an empty test command (#1850)", () => {
  assert.equal((kitDefaults().commands as { test: string }).test, "");
  assert.equal((parseConfig("maintainers: [alice]\nlabels: []\n").config.commands as { test: string }).test, "");
  const tpl = fs.readFileSync(path.join(ROOT, "workflow", "templates", "apm.example.yml"), "utf8");
  assert.match(tpl, /^ {2}test: ""$/m, "the template writes no test command");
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

test("config schema: runtime entries are typed by kind", () => {
  const base = { id: "x", at: "2026-12-06T10:00:00Z", by: "alice" };
  assert.deepEqual(validateRuntimeEntry({ ...base, kind: "override", key: "dispatch.capacity.implementer", value: 1, until: "2026-12-06T18:00:00Z" }), []);
  assert.ok(validateRuntimeEntry({ ...base, kind: "override", key: "dispatch.capacity.implementer", value: "one" })[0].includes("whole number"));
  assert.ok(validateRuntimeEntry({ ...base, kind: "override", key: "dispatch.maxImplementers", value: 1 })[0].includes("apm-flow migrate"));
  assert.ok(validateRuntimeEntry({ ...base, kind: "override", key: "maintainers", value: [] })[0].includes("repository fact"));
  assert.ok(validateRuntimeEntry({ ...base, kind: "defer" }).some((e) => e.includes("issue is required")));
  assert.deepEqual(validateRuntimeEntry({ ...base, kind: "defer", issue: 3, until: { labelled: "Size:*" } }), []);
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
  assert.equal(SCHEMA.t, "object");
});
