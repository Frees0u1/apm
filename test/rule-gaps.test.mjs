import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { kitDefaults, validateValue } from "../shared/config-schema.mjs";
import { ConfigStore, grantCovers } from "../workflow/lib/config/store.mjs";
import { grantPatternForShape } from "../workflow/lib/denial-shape.mjs";
import { decide, describeDecision, openDecisions, readDecision, requestDecision } from "../workflow/lib/engine/decisions.mjs";
import { openRuleGapDecisions } from "../workflow/lib/engine/rule-gaps.mjs";
import { applyDecision } from "../workflow/lib/engine/stalled.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";

const HOUR = 3600_000;
// A policy denial of a capability that is not forbidden outright: a rule gap.
const GAP = "policy:read/no-admin";

function makeEngine({ threshold = 2, window = "24h", now = Date.parse("2026-12-15T12:00:00Z") } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-rule-gaps-"));
  const store = new ConfigStore({ root: tmp, env: { APM_CONFIG_HOME: tmp }, slug: "acme/widgets", now: () => clock });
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

describe("once answers", () => {
  const answer = { kind: "permission.answer", answer: "once", role: "implementer", rule: "needs:command/go", tier: 3, subject: "go -C backend test", run: "r" };

  it("joins older events and counts distinct requests across both sources", (t) => {
    const engine = makeEngine({ threshold: 5 });
    t.after(engine.cleanup);
    const append = (e) => engine.state.events.append(e, engine.now() - 1);
    append({ ...answer, request: "a", resolution: "maintainer:once" });
    append({ ...answer, request: "a" });
    append({ ...answer, request: "b", resolution: "supervisor:once" });
    append({ ...answer, kind: "permission", decision: "deny", request: "c" });
    append({ ...answer, request: "c" });
    append({ kind: "permission.answer", answer: "once", run: "r", request: "d", subject: answer.subject });
    assert.deepEqual(openRuleGapDecisions(engine), []);
    append({ ...answer, kind: "permission", decision: "pending", request: "d" });
    const [id] = openRuleGapDecisions(engine);
    assert.deepEqual(openRuleGapDecisions(engine), []);
    const card = readDecision(engine.state, id);
    assert.equal(card.context.count, 3);
    assert.equal(card.context.source, "once");
    assert.equal(card.context.pattern, "go -C backend test *");
    for (const pattern of ["", "*", "sh -c *", "gh pr merge *", "go test /Users/example", "git *", "rm *", "go test *", "make *", "uv run bash *"]) {
      assert.throws(() => decide(engine.state, id, "allow", { pattern }), { code: "BAD_PATTERN" });
    }
    assert.throws(() => decide(engine.state, id, "ignore", { pattern: "go test" }), { code: "BAD_PATTERN" });
    const d = decide(engine.state, id, "allow", { by: "alice", pattern: answer.subject, now: engine.now() });
    assert.equal(d.answer.pattern, answer.subject);
    applyDecision(engine, d, { authorized: true, now: engine.now() });
    assert.equal(engine.store.localPermissions()[0].pattern, answer.subject);
  });

  it("excludes deliberate waits and dismisses cards covered by configured rules", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    engine.config.permissions.repeatedAllows = { threshold: 1, window: null };
    const append = (fields) => engine.state.events.append({ ...answer, ...fields }, engine.now() - 1);
    append({ request: "disabled", subject: "uv run pytest" });
    assert.deepEqual(openRuleGapDecisions(engine), []);
    engine.config.permissions.repeatedAllows.window = "24h";
    for (const rule of ["rule:install", "rule:spawn-agent", "rule:intake-file", "rule:read-outside", "entry:ask"]) append({ rule, request: rule });
    append({ held: "user-ask", request: "ask" });
    append({ held: "invariant-text", request: "held" });
    append({ tier: 0, request: "zero" });
    append({ subject: "go test && pwd", request: "compound" });
    assert.equal(openRuleGapDecisions(engine).length, 1);
    engine.config.permissions.rules = { implementer: [{ match: "command uv *", decision: "allow" }] };
    assert.deepEqual(openRuleGapDecisions(engine), []);
    assert.deepEqual(openDecisions(engine.state), []);
  });

  it("rejects edits on other card kinds", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    const { decision } = requestDecision(engine.state, {
      kind: "ask", key: "ask:1", question: "Proceed?",
      options: [{ id: "allow", label: "Allow", effect: "Proceed" }, { id: "ignore", label: "Ignore", effect: "Stop" }],
    });
    assert.throws(() => decide(engine.state, decision.id, "allow", { pattern: "uv run *" }), { code: "BAD_PATTERN" });
  });

  it("rejects an unsafe answer at apply time", (t) => {
    const engine = makeEngine();
    t.after(engine.cleanup);
    engine.config.permissions.repeatedAllows = { threshold: 1 };
    engine.state.events.append(answer, engine.now() - 1);
    const [id] = openRuleGapDecisions(engine);
    const d = decide(engine.state, id, "allow", { by: "alice", now: engine.now() });
    for (const pattern of ["*", "git *", "go test *"]) {
      d.answer.pattern = pattern;
      applyDecision(engine, d, { authorized: true, now: engine.now() });
      assert.deepEqual(engine.store.localPermissions(), [], pattern);
    }
  });

  it("does not count an older answer to a held wait", (t) => {
    const engine = makeEngine({ threshold: 1 });
    t.after(engine.cleanup);
    engine.state.events.append({ ...answer, kind: "permission", decision: "pending", request: "h", held: "escapes-worktree" }, engine.now() - 1);
    engine.state.events.append({ kind: "permission.answer", answer: "once", run: answer.run, request: "h", subject: answer.subject }, engine.now() - 1);
    assert.deepEqual(openRuleGapDecisions(engine), []);
  });
});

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
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", request: "q1", decision: "deny", rule: GAP, tier: 2, subject: "git fetch" }, t0 - 2000);
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", request: "q1", decision: "deny", rule: GAP, tier: 2, subject: "git fetch" }, t0 - 1500);
      assert.deepEqual(openRuleGapDecisions(engine), []);

      // A second distinct request reaches threshold 2 -> opens 1 card.
      engine.state.events.append({ kind: "permission", run: "r2", role: "implementer", request: "q2", decision: "deny", rule: GAP, tier: 2, subject: "git fetch" }, t0 - 1000);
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
      engine.state.events.append({ kind: "permission", run: "r3", role: "implementer", request: "q3", decision: "deny", rule: GAP, tier: 2, subject: "git fetch" }, t0 - 500);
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
        { rule: GAP, tier: 2, subject: "sh -c" },
        { rule: GAP, tier: 2, subject: "sh -c" },
        { rule: GAP, tier: 2, subject: "unrecognized command (unknown)" },
        { rule: GAP, tier: 2, subject: "unrecognized command (unknown)" },
      ].entries()) {
        engine.state.events.append({ kind: "permission", run: `r${i}`, role: "implementer", request: `q${i}`, decision: "deny", ...ev }, t0 - 1000 + i);
      }
      assert.deepEqual(openRuleGapDecisions(engine), []);
      assert.equal(openDecisions(engine.state).length, 0);
    } finally {
      engine.cleanup();
    }
  });

  it("Allow writes a local entry and covers subsequent matching commands; Ignore stops new cards past the window", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", request: "q1", decision: "deny", rule: GAP, tier: 2, subject: "git fetch" }, t0 - 2000);
      engine.state.events.append({ kind: "permission", run: "r2", role: "implementer", request: "q2", decision: "deny", rule: GAP, tier: 2, subject: "git fetch" }, t0 - 1000);
      const [id1] = openRuleGapDecisions(engine);
      const d1 = decide(engine.state, id1, "allow", { by: "alice", maintainers: ["alice"], now: t0 });
      applyDecision(engine, d1, { authorized: true, now: t0 });

      const grants = engine.store.localPermissions();
      assert.equal(grants.length, 1);
      assert.equal(grants[0].role, "implementer");
      assert.equal(grants[0].pattern, "git fetch *");
      assert.equal(grantCovers(grants[0], "implementer", "git fetch"), true);
      assert.equal(grantCovers(grants[0], "implementer", "git fetch origin"), true);

      // Ignore suppresses reopening within the window and after it.
      engine.state.events.append({ kind: "permission", run: "r3", role: "reviewer", request: "q3", decision: "deny", rule: GAP, tier: 2, subject: "npm view" }, t0 - 2000);
      engine.state.events.append({ kind: "permission", run: "r4", role: "reviewer", request: "q4", decision: "deny", rule: GAP, tier: 2, subject: "npm view" }, t0 - 1000);
      const [id2] = openRuleGapDecisions(engine);
      const d2 = decide(engine.state, id2, "ignore", { by: "alice", maintainers: ["alice"], now: t0 });
      applyDecision(engine, d2, { authorized: true, now: t0 });

      // More denials 1 hour later are still suppressed.
      engine.setNow(t0 + HOUR);
      engine.state.events.append({ kind: "permission", run: "r5", role: "reviewer", request: "q5", decision: "deny", rule: GAP, tier: 2, subject: "npm view" }, t0 + HOUR - 2000);
      engine.state.events.append({ kind: "permission", run: "r6", role: "reviewer", request: "q6", decision: "deny", rule: GAP, tier: 2, subject: "npm view" }, t0 + HOUR - 1000);
      assert.deepEqual(openRuleGapDecisions(engine), []);

      // Denials after the 24h window open no new card either: Ignore holds for its key.
      engine.setNow(t0 + 25 * HOUR);
      engine.state.events.append({ kind: "permission", run: "r7", role: "reviewer", request: "q7", decision: "deny", rule: GAP, tier: 2, subject: "npm view" }, t0 + 25 * HOUR - 2000);
      engine.state.events.append({ kind: "permission", run: "r8", role: "reviewer", request: "q8", decision: "deny", rule: GAP, tier: 2, subject: "npm view" }, t0 + 25 * HOUR - 1000);
      assert.deepEqual(openRuleGapDecisions(engine), []);
      assert.equal(openDecisions(engine.state).length, 0);
    } finally {
      engine.cleanup();
    }
  });

  it("disables detection when window is null", () => {
    const engine = makeEngine({ threshold: 1, window: null });
    try {
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", request: "q1", decision: "deny", rule: GAP, tier: 2, subject: "git fetch" }, engine.now() - 1000);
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
      engine.state.events.append({ kind: "permission", run: "r1", role: "implementer", provider: "agy", request: "q1", decision: "deny", rule: GAP, tier: 2, subject: "git fetch" }, t0 - 2000);
      engine.state.events.append({ kind: "permission", run: "r2", role: "implementer", provider: "agy", request: "q2", decision: "deny", rule: GAP, tier: 2, subject: "git fetch" }, t0 - 1000);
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

// Only denials that no rule chose on purpose count, and one Ignore answer holds from its answer time.
describe("rule gaps: deliberate denials and Ignore", () => {
  let seq = 0;
  const deny = (engine, role, rule, subject, at, extra = {}) => {
    seq += 1;
    engine.state.events.append({ kind: "permission", run: `r${seq}`, role, request: `q${seq}`, decision: "deny", rule, tier: 2, subject, ...extra }, at);
  };
  const cards = (engine) => openDecisions(engine.state).filter((d) => d.kind === "rule-gap");

  it("opens no card for repeated kit, configured or manifest denials", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      for (let i = 0; i < 10; i += 1) {
        deny(engine, "implementer", "rule:read-outside", "grep", t0 - 10_000 + i);
        deny(engine, "implementer", "rule:heredoc-write outside", "cat", t0 - 9_000 + i);
        deny(engine, "implementer", "rule:inline-script outside", "node", t0 - 8_000 + i);
        deny(engine, "supervisor", "manifest:supervisor approve", "apm-flow supervisor approve", t0 - 7_000 + i);
        deny(engine, "implementer", "rule:no-curl", "curl", t0 - 6_000 + i, { tier: 1 });
      }
      assert.deepEqual(openRuleGapDecisions(engine), []);
      assert.equal(cards(engine).length, 0);
    } finally {
      engine.cleanup();
    }
  });

  it("opens no card for a policy denial of a capability the broker forbids outright", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      for (let i = 0; i < 3; i += 1) {
        deny(engine, "verifier", "policy:review/no-push", "git push", t0 - 5_000 + i);
        deny(engine, "reviewer", "policy:review/no-test", "npm test", t0 - 4_000 + i);
        deny(engine, "supervisor", "policy:supervisor/no-gh-write", "gh issue comment", t0 - 3_000 + i);
        deny(engine, "planner", "policy:read/no-write", "npm pkg", t0 - 2_000 + i);
      }
      assert.deepEqual(openRuleGapDecisions(engine), []);
      assert.equal(cards(engine).length, 0);
    } finally {
      engine.cleanup();
    }
  });

  it("an Allow answer on a card that a deliberate deny opened writes no grant", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      const { decision } = requestDecision(engine.state, {
        kind: "rule-gap", target: "rule-gap:implementer:cat", key: "rule-gap:implementer:cat", maintainerOnly: true,
        title: "implementer: cat", question: "Denied 3 times in the last 24h (rule:heredoc-write outside). Allow `cat *`?",
        options: [{ id: "allow", label: "Allow", effect: "Add this permission grant" }, { id: "ignore", label: "Ignore", effect: "Close" }],
        context: { role: "implementer", shape: "cat", pattern: "cat *", count: 3, rule: "rule:heredoc-write outside", windowMs: 24 * HOUR },
      }, t0 - HOUR);
      const answered = decide(engine.state, decision.id, "allow", { by: "alice", maintainers: ["alice"], now: t0 });
      applyDecision(engine, answered, { authorized: true, now: t0 });
      assert.deepEqual(engine.store.grants(), []);
      assert.equal(readDecision(engine.state, decision.id).answer.applied.what, "rejected-not-a-gap");
    } finally {
      engine.cleanup();
    }
  });

  it("still opens one card with Allow and Ignore for repeated needs: and policy: denials", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      for (let i = 0; i < 3; i += 1) {
        deny(engine, "implementer", "needs:command/gh", "gh api", t0 - 5_000 + i);
        deny(engine, "reviewer", "policy:review/no-state", "npm view", t0 - 4_000 + i);
      }
      assert.equal(openRuleGapDecisions(engine).length, 2);
      const open = cards(engine);
      assert.deepEqual(open.map((d) => d.title).sort(), ["implementer: gh api", "reviewer: npm view"]);
      for (const d of open) assert.deepEqual(d.options.map((o) => o.id), ["allow", "ignore"]);
      assert.deepEqual(openRuleGapDecisions(engine), [], "a second tick opens no duplicate");
    } finally {
      engine.cleanup();
    }
  });

  it("an Ignore answered but not yet applied stops a second card for the same key", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      deny(engine, "implementer", GAP, "git fetch", t0 - 2000);
      deny(engine, "implementer", GAP, "git fetch", t0 - 1000);
      const [id] = openRuleGapDecisions(engine);
      const answered = decide(engine.state, id, "ignore", { by: "alice", maintainers: ["alice"], now: t0 + 1000 });
      assert.equal(answered.status, "answered");
      engine.setNow(t0 + 2000);
      deny(engine, "implementer", GAP, "git fetch", t0 + 1500);
      deny(engine, "implementer", GAP, "git fetch", t0 + 1600);
      assert.deepEqual(openRuleGapDecisions(engine), []);
      assert.equal(cards(engine).length, 0);
    } finally {
      engine.cleanup();
    }
  });

  it("counts denials from the answer time (answer.applied.at, else answer.at), not from the card's open time", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      // Card A opens at t0, is answered Allow and applied at t0+2h; the grant is revoked at t0+3h.
      deny(engine, "implementer", GAP, "git fetch", t0 - 2000);
      deny(engine, "implementer", GAP, "git fetch", t0 - 1000);
      const [idA] = openRuleGapDecisions(engine);
      engine.setNow(t0 + 2 * HOUR);
      const dA = decide(engine.state, idA, "allow", { by: "alice", maintainers: ["alice"], now: t0 + 2 * HOUR - 60_000 });
      applyDecision(engine, dA, { authorized: true, now: t0 + 2 * HOUR });
      engine.setNow(t0 + 3 * HOUR);
      for (const g of engine.store.localPermissions()) engine.store.removePermissionEntry(g.id, { by: "alice" });
      // Two denials after the open time but before the answer: they do not count.
      deny(engine, "implementer", GAP, "git fetch", t0 + HOUR);
      deny(engine, "implementer", GAP, "git fetch", t0 + HOUR + 1000);
      assert.deepEqual(openRuleGapDecisions(engine), []);
      // Two denials after the applied time do.
      engine.setNow(t0 + 4 * HOUR);
      deny(engine, "implementer", GAP, "git fetch", t0 + 4 * HOUR - 2000);
      deny(engine, "implementer", GAP, "git fetch", t0 + 4 * HOUR - 1000);
      assert.equal(openRuleGapDecisions(engine).length, 1);

      // Card B (another key) is answered Allow and not yet applied: answer.at is the time.
      deny(engine, "reviewer", GAP, "npm view", t0 + 4 * HOUR - 2000);
      deny(engine, "reviewer", GAP, "npm view", t0 + 4 * HOUR - 1000);
      const [idB] = openRuleGapDecisions(engine);
      decide(engine.state, idB, "allow", { by: "alice", maintainers: ["alice"], now: t0 + 6 * HOUR });
      engine.setNow(t0 + 7 * HOUR);
      deny(engine, "reviewer", GAP, "npm view", t0 + 5 * HOUR);
      deny(engine, "reviewer", GAP, "npm view", t0 + 5 * HOUR + 1000);
      assert.deepEqual(openRuleGapDecisions(engine), []);
    } finally {
      engine.cleanup();
    }
  });

  it("dismisses an open card that a deliberate deny opened before this rule", () => {
    const engine = makeEngine({ threshold: 2, window: "24h" });
    try {
      const t0 = engine.now();
      const { decision } = requestDecision(engine.state, {
        kind: "rule-gap", target: "rule-gap:implementer:cat", key: "rule-gap:implementer:cat", maintainerOnly: true,
        title: "implementer: cat", question: "Denied 3 times in the last 24h (rule:heredoc-write outside). Allow `cat *`?",
        options: [{ id: "allow", label: "Allow", effect: "Add this permission grant" }, { id: "ignore", label: "Ignore", effect: "Close" }],
        context: { role: "implementer", shape: "cat", pattern: "cat *", count: 3, rule: "rule:heredoc-write outside", windowMs: 24 * HOUR },
      }, t0 - HOUR);
      assert.equal(cards(engine).length, 1);
      openRuleGapDecisions(engine);
      assert.equal(cards(engine).length, 0);
      const closed = readDecision(engine.state, decision.id);
      assert.equal(closed.status, "dismissed");
      assert.equal(closed.dismissed.reason, "not-a-gap");
    } finally {
      engine.cleanup();
    }
  });
});
