// The target union never lists a bare base next to its own pools: with pools enabled the bare entry would add
// a second tile with no windows of its own (docs/board.md Providers, workflow/spec/engine.md `engine panel`).
import assert from "node:assert/strict";
import test from "node:test";
import { allParticipatingTargets, normalizeTargets } from "../workflow/lib/providers.mjs";
import { profileProviders } from "../workflow/lib/engine/quota.mjs";

test("normalizeTargets drops a bare base when its pools are present", () => {
  assert.deepEqual(normalizeTargets(["agy", "agy:gemini", "agy:claude-gpt"]), ["agy:gemini", "agy:claude-gpt"]);
  assert.deepEqual(normalizeTargets(["agy:gemini", "claude"]), ["agy:gemini", "claude"]);
  assert.deepEqual(normalizeTargets(["agy"]), ["agy"]);
  assert.deepEqual(normalizeTargets(["agy", "agy", null]), ["agy"]);
  assert.deepEqual(normalizeTargets([]), []);
});

test("allParticipatingTargets drops a default bare base next to enabled pools", () => {
  const config = {
    dispatch: { provider: "agy", providers: [], roles: { implementer: ["agy:gemini", "agy:claude-gpt"] } },
    review: { providers: [] },
  };
  assert.deepEqual(allParticipatingTargets(config), ["agy:gemini", "agy:claude-gpt"]);
});

test("allParticipatingTargets keeps a bare base with no pools", () => {
  const config = { dispatch: { provider: "claude", providers: [], roles: {} }, review: { providers: [] } };
  assert.deepEqual(allParticipatingTargets(config), ["claude"]);
});

test("profileProviders tracks per pool, not the redundant bare base", () => {
  const config = {
    dispatch: { provider: "agy", providers: [], roles: { implementer: ["agy:gemini", "agy:claude-gpt"] } },
    review: { providers: [] },
  };
  assert.deepEqual(profileProviders(config), ["agy:gemini", "agy:claude-gpt"]);
});
