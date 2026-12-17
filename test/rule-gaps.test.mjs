import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { kitDefaults, validateValue } from "../shared/config-schema.mjs";
import { ConfigStore, grantCovers } from "../workflow/lib/config/store.mjs";
import { grantPatternForShape } from "../workflow/lib/denial-shape.mjs";
import { decide, describeDecision, openDecisions } from "../workflow/lib/engine/decisions.mjs";
import { openRuleGapDecisions } from "../workflow/lib/engine/rule-gaps.mjs";
import { applyDecision } from "../workflow/lib/engine/stalled.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";

const HOUR = 3600_000;

function makeEngine({ threshold = 2, window = "24h", now = Date.parse("2026-12-15T12:00:00Z") } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-rule-gaps-"));
  const store = new ConfigStore({ env: { APM_CONFIG_HOME: tmp }, slug: "acme/widgets", now: () => clock });
  const state = stateOf(tmp);
  let clock = now;
  const engine = {
    dir: tmp,
    state,
    store,
    config: {
      maintainers: ["alice"],
      permissions: { repeatedDenials: { threshold, window } },
    },
    now: () => clock,
    setNow(t) { clock = t; },
    cleanup() { fs.rmSync(tmp, { recursive: true, force: true }); },
  };
  return engine;
}

describe("grantPatternForShape", () => {
  it("maps safe command and MCP shapes to grant patterns", () => {
    assert.equal(grantPatternForShape("git fetch"), "git fetch *");
    assert.equal(grantPatternForShape("apm-flow status"), "apm-flow status *");
    assert.equal(grantPatternForShape("node --test"), "node --test *");
    assert.equal(grantPatternForShape("mcp agy-fast/batch_search"), "mcp agy-fast/batch_search");
  });

  it("rejects non-grantable, pathless, compound, and shell/eval shapes", () => {
    for (const shape of [
      "", "   ", null, undefined,
      "unrecognized command (unknown)", "unrecognized command (git)",
      "shell redirect", "git status && git diff",
      "Read", "Edit", "Fetch", "sub_agent", "question", "other", "mcp",
      "mcp bad/tool/extra", "mcp ../evil/tool",
      "node", "node -e", "python", "python -c", "python3", "python3 -c", "ruby", "perl",
      "sh", "bash", "zsh", "sh -c", "bash -c", "zsh -c",
      "sudo", "su",
    ]) {
      assert.equal(grantPatternForShape(shape), null, `expected null for ${String(shape)}`);
    }
  });
});

describe("grantCovers bare prefix", () => {
  it("matches both bare command and command with arguments for trailing ' *'", () => {
    const grant = { role: "implementer", pattern: "git fetch *" };
    assert.equal(grantCovers(grant, "implementer", "git fetch"), true);
    assert.equal(grantCovers(grant, "implementer", "git fetch origin"), true);
    assert.equal(grantCovers(grant, "implementer", "git fetcher"), false);
    assert.equal(grantCovers(grant, "reviewer", "git fetch"), false);
  });
});

describe("permissions.repeatedDenials config schema", () => {
  it("defaults to threshold 2 and window 24h and validates overrides", () => {
    const defaults = kitDefaults();
    assert.deepEqual(defaults.permissions.repeatedDenials, { threshold: 2, window: "24h" });
    assert.equal(validateValue({ permissions: { repeatedDenials: { threshold: 3, window: "12h" } } }).errors.length, 0);
    assert.equal(validateValue({ permissions: { repeatedDenials: { threshold: 1, window: null } } }).errors.length, 0);
    assert.ok(validateValue({ permissions: { repeatedDenials: { threshold: 0, window: "24h" } } }).errors.length > 0);
    assert.ok(validateValue({ permissions: { repeatedDenials: { threshold: 2, window: "forever" } } }).errors.length > 0);
  });
});

describe("openRuleGapDecisions & applyDecision", () => {
  it("opens one deduplicated rule-gap card at threshold and deduplicates retried requests", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      // Same (run, request) logged twice should count as 1 denial.
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", request: "q1", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "git fetch" }, t0 - 2000);
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", request: "q1", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "git fetch" }, t0 - 1500);
      assert.deepEqual(openRuleGapDecisions(engine), []);

      // A second distinct request reaches threshold 2 -> opens 1 card.
      engine.state.events.append({ kind: "permission", run: "r2", role: "implementer", request: "q2", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "git fetch" }, t0 - 1000);
      const opened = openRuleGapDecisions(engine);
      assert.equal(opened.length, 1);
      const [card] = openDecisions(engine.state);
      assert.equal(card.kind, "rule-gap");
      assert.equal(card.maintainerOnly, true);
      assert.equal(card.context.pattern, "git fetch *");
      assert.equal(card.context.count, 2);
      assert.equal(card.title, "implementer: git fetch");
      assert.doesNotMatch(card.question, /implementer|git fetch(?! \*)/, "role and shape are in the title; the question does not repeat them");
      assert.ok(!card.options.some((o) => o.effect.includes("git fetch")), "the pattern is stated once, in the question");
      assert.ok(!describeDecision(card).includes("Facts:"));

      // A third denial does not open a duplicate card.
      engine.state.events.append({ kind: "permission", run: "r3", role: "implementer", request: "q3", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "git fetch" }, t0 - 500);
      assert.deepEqual(openRuleGapDecisions(engine), []);
      assert.equal(openDecisions(engine.state).length, 1);
    } finally {
      engine.cleanup();
    }
  });

  it("never opens rule-gap cards for Tier 0 invariants or non-grantable shapes", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      for (const [i, ev] of [
        { rule: "invariant:no-force-push", tier: 0, subject: "git push --force" },
        { rule: "invariant:no-force-push", tier: 0, subject: "git push --force" },
        { rule: "invariant:no-reset", tier: null, subject: "git reset --hard" },
        { rule: "invariant:no-reset", tier: null, subject: "git reset --hard" },
        { rule: "policy:default-deny", tier: 2, subject: "sh -c" },
        { rule: "policy:default-deny", tier: 2, subject: "sh -c" },
        { rule: "policy:default-deny", tier: 2, subject: "unrecognized command (unknown)" },
        { rule: "policy:default-deny", tier: 2, subject: "unrecognized command (unknown)" },
      ].entries()) {
        engine.state.events.append({ kind: "permission", run: `r${i}`, role: "implementer", request: `q${i}`, decision: "deny", ...ev }, t0 - 1000 + i);
      }
      assert.deepEqual(openRuleGapDecisions(engine), []);
      assert.equal(openDecisions(engine.state).length, 0);
    } finally {
      engine.cleanup();
    }
  });

  it("Allow writes a grant and covers subsequent matching commands; Ignore suppresses reopening for the window", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", request: "q1", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "git fetch" }, t0 - 2000);
      engine.state.events.append({ kind: "permission", run: "r2", role: "implementer", request: "q2", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "git fetch" }, t0 - 1000);
      const [id1] = openRuleGapDecisions(engine);
      const d1 = decide(engine.state, id1, "allow", { by: "alice", maintainers: ["alice"], now: t0 });
      applyDecision(engine, d1, { authorized: true, now: t0 });

      const grants = engine.store.grants();
      assert.equal(grants.length, 1);
      assert.equal(grants[0].role, "implementer");
      assert.equal(grants[0].pattern, "git fetch *");
      assert.equal(grantCovers(grants[0], "implementer", "git fetch"), true);
      assert.equal(grantCovers(grants[0], "implementer", "git fetch origin"), true);

      // Ignore suppresses reopening within window, then allows reopening after window expires.
      engine.state.events.append({ kind: "permission", run: "r3", role: "reviewer", request: "q3", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "npm view" }, t0 - 2000);
      engine.state.events.append({ kind: "permission", run: "r4", role: "reviewer", request: "q4", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "npm view" }, t0 - 1000);
      const [id2] = openRuleGapDecisions(engine);
      const d2 = decide(engine.state, id2, "ignore", { by: "alice", maintainers: ["alice"], now: t0 });
      applyDecision(engine, d2, { authorized: true, now: t0 });

      // More denials 1 hour later are still suppressed.
      engine.setNow(t0 + HOUR);
      engine.state.events.append({ kind: "permission", run: "r5", role: "reviewer", request: "q5", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "npm view" }, t0 + HOUR - 2000);
      engine.state.events.append({ kind: "permission", run: "r6", role: "reviewer", request: "q6", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "npm view" }, t0 + HOUR - 1000);
      assert.deepEqual(openRuleGapDecisions(engine), []);

      // Denials after 24h window reopen a new card.
      engine.setNow(t0 + 25 * HOUR);
      engine.state.events.append({ kind: "permission", run: "r7", role: "reviewer", request: "q7", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "npm view" }, t0 + 25 * HOUR - 2000);
      engine.state.events.append({ kind: "permission", run: "r8", role: "reviewer", request: "q8", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "npm view" }, t0 + 25 * HOUR - 1000);
      const reopened = openRuleGapDecisions(engine);
      assert.equal(reopened.length, 1);
    } finally {
      engine.cleanup();
    }
  });

  it("disables detection when window is null", () => {
    const engine = makeEngine({ threshold: 1, window: null });
    try {
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", request: "q1", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "git fetch" }, engine.now() - 1000);
      assert.deepEqual(openRuleGapDecisions(engine), []);
    } finally {
      engine.cleanup();
    }
  });

  it("does not let a provider-scoped grant suppress or dismiss denials on another provider", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      engine.store.addGrant({ role: "implementer", pattern: "git fetch *", provider: "claude", by: "alice", reason: "claude only" });
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", provider: "agy", request: "q1", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "git fetch" }, t0 - 2000);
      engine.state.events.append({ kind: "permission", run: "r2", role: "implementer", provider: "agy", request: "q2", decision: "deny", rule: "policy:default-deny", tier: 2, subject: "git fetch" }, t0 - 1000);
      const opened = openRuleGapDecisions(engine);
      assert.equal(opened.length, 1);
      // Re-running does not dismiss the open card because the grant is claude-only.
      assert.deepEqual(openRuleGapDecisions(engine), []);
      assert.equal(openDecisions(engine.state).length, 1);
    } finally {
      engine.cleanup();
    }
  });
});
