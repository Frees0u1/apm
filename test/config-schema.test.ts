import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { coherence, kitDefaults, misplacedKeys, nodeAt, scopeOf, SCHEMA, suggest, toJsonSchema, validateRuntimeEntry, validateValue } from "../shared/config-schema.mjs";

// The kit's CLI module has no type declarations; only parseConfig is needed here.
const legacyModule: string = "../workflow/lib/config.mjs";
const { parseConfig } = (await import(legacyModule)) as { parseConfig: (text: string) => { config: Record<string, unknown> } };

const ROOT = path.resolve(import.meta.dirname, "..");

test("config schema: kit defaults equal the defaults the old validator fills in", () => {
  const legacy = parseConfig("maintainers: [alice]\nlabels: []\n").config;
  const kit = kitDefaults();
  for (const key of Object.keys(legacy).filter((k) => !["maintainers", "labels"].includes(k))) assert.deepEqual(kit[key], legacy[key], key);
  assert.deepEqual((kit.engine as { intervalSeconds: number }).intervalSeconds, 30);
  assert.equal((kit.verifier as { timeoutMinutes: number }).timeoutMinutes, 20);
});

test("config schema: unknown keys are warnings with a suggestion, wrong types are errors", () => {
  const r = validateValue({ dispatch: { maxImplementer: 2, maxImplementers: "2" }, quota: { pausePercent: 120 }, reprot: {} });
  assert.ok(r.warnings.includes("dispatch.maxImplementer: unknown key (did you mean dispatch.maxImplementers?)"), r.warnings.join());
  assert.ok(r.warnings.some((w) => w.startsWith("reprot: unknown key (did you mean report?)")));
  assert.ok(r.errors.some((e) => e.startsWith("dispatch.maxImplementers: a whole number")));
  assert.ok(r.errors.includes("quota.pausePercent: at most 100"));
  assert.deepEqual(validateValue({ dispatch: { roles: { implementor: "claude" } } }).errors, ['dispatch.roles.implementor: "implementor" is not one of implementer, planner, verifier, reviewer, lander, setup (did you mean implementer?)']);
  assert.equal(suggest("zzz", ["report"]), null);
  // Open provider blocks accept adapter keys the kit does not list.
  assert.deepEqual(validateValue({ providers: { claude: { someNewKey: 1, tiers: { light: "haiku" } } } }), { errors: [], warnings: [] });
});

test("config schema: postMerge is a brief path or the pipelines mapping", () => {
  assert.deepEqual(validateValue({ postMerge: ".github/apm/post-merge.md" }).errors, []);
  assert.deepEqual(validateValue({ postMerge: { pipelines: [{ id: "a", when: { base: "main" }, steps: [{ id: "x", run: "true" }] }] } }).errors, []);
  assert.deepEqual(validateValue({ postMerge: { pipelines: [{ id: "a", steps: [{ id: "x" }] }] } }).errors, ["postMerge.pipelines[0].steps[0].run: required"]);
  assert.ok(validateValue({ postMerge: { pipelines: [{ id: "bad id", steps: [] }] } }).errors.some((e) => e.includes("does not match")));
  assert.ok(validateValue({ postMerge: 3 }).errors.length);
});

test("config schema: scopes put repository facts and run policy in their layers", () => {
  assert.equal(scopeOf("maintainers"), "repo");
  assert.equal(scopeOf("dispatch.providers"), "policy");
  assert.equal(scopeOf("review.domains"), "repo");
  assert.equal(scopeOf("review.providers"), "policy");
  assert.equal(scopeOf("postMerge.pipelines"), "repo");
  assert.equal(scopeOf("postMerge.skip"), "policy");
  assert.equal(scopeOf("providers.claude.tiers.light"), "policy");
  assert.equal(nodeAt("no.such.key"), null);
  assert.deepEqual(misplacedKeys({ maintainers: [], dispatch: { provider: "claude" }, review: { domains: [], providers: [] }, postMerge: { pipelines: [], skip: [] }, designSkills: { primary: "" } }, ["policy"]), ["maintainers", "review.domains", "postMerge.pipelines"]);
});

test("config schema: coherence keeps roles and reviewers inside the allowed providers and parseOnly out of work", () => {
  assert.deepEqual(coherence({ dispatch: { providers: ["codebuddy"], roles: { verifier: ["claude"] } }, review: { providers: ["codebuddy"] } }), ['dispatch.roles.verifier: "claude" is not in dispatch.providers (codebuddy)']);
  assert.deepEqual(coherence({ dispatch: { providers: ["agy:gemini", "claude"], roles: { implementer: ["agy:gemini", "agy"] } } }), []);
  assert.deepEqual(coherence({ dispatch: { providers: ["claude"] }, review: { providers: ["codex"] } }), ['review.providers: "codex" is not in dispatch.providers (claude)']);
  assert.ok(coherence({ dispatch: { provider: "old", providers: ["old"] }, providers: { old: { parseOnly: true } } })[0].includes("parseOnly"));
  // No dispatch.providers: roles may name any provider (today's behavior).
  assert.deepEqual(coherence({ dispatch: { provider: "claude", roles: { reviewer: ["codex"] } } }), []);
  const pm = { pipelines: [{ id: "p", steps: [{ id: "pull", run: "git pull" }, { id: "install", run: "npm i -g .", machine: true }] }] };
  assert.deepEqual(coherence({ postMerge: { ...pm, skip: ["install"], overrides: { "p.install": { run: "x" } } } }), []);
  assert.deepEqual(coherence({ postMerge: { ...pm, skip: ["pull", "nope"] } }), ['postMerge.skip: "pull" is not a machine step; only steps marked machine: true can be skipped', 'postMerge.skip: no step "nope"']);
});

test("config schema: runtime entries are typed by kind", () => {
  const base = { id: "x", at: "2026-12-06T10:00:00Z", by: "alice" };
  assert.deepEqual(validateRuntimeEntry({ ...base, kind: "override", key: "dispatch.maxImplementers", value: 1, until: "2026-12-06T18:00:00Z" }), []);
  assert.ok(validateRuntimeEntry({ ...base, kind: "override", key: "dispatch.maxImplementers", value: "one" })[0].includes("whole number"));
  assert.ok(validateRuntimeEntry({ ...base, kind: "override", key: "maintainers", value: [] })[0].includes("repository fact"));
  assert.ok(validateRuntimeEntry({ ...base, kind: "defer" }).some((e) => e.includes("issue is required")));
  assert.deepEqual(validateRuntimeEntry({ ...base, kind: "defer", issue: 3, until: { labelled: "Size:*" } }), []);
  assert.ok(validateRuntimeEntry({ ...base, kind: "pause", until: "soon" }).some((e) => e.includes("not a time")));
  assert.ok(validateRuntimeEntry({ ...base, kind: "nope" }).length);
});

test("config schema: workflow/spec/config.schema.json is generated from the schema", () => {
  const file = JSON.parse(fs.readFileSync(path.join(ROOT, "workflow", "spec", "config.schema.json"), "utf8")) as { properties: Record<string, Record<string, unknown>> };
  assert.deepEqual(file, toJsonSchema(), "regenerate workflow/spec/config.schema.json from toJsonSchema()");
  assert.equal(file.properties.maintainers["x-apm-scope"], "repo");
  assert.equal(SCHEMA.t, "object");
});
