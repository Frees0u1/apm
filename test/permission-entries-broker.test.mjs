// The broker applies the user's permission entries before the kit's rules.
import assert from "node:assert/strict";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { roleRules } from "../workflow/lib/config/permission-entries.mjs";
import { effectiveRules } from "../workflow/lib/rule-list.mjs";
import { preapprovedTools } from "../workflow/lib/rules.mjs";
import { skillAllowOverridden } from "../workflow/lib/skill-names.mjs";
import { explain } from "../workflow/lib/explain.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";

const ctx = { worktree: "/r/.worktrees/issue-1", repo: "/r", commands: { test: "npm test" }, checks: {}, verification: [] };
const bash = (command) => ({ id: "p1", provider: "claude", name: "Bash", kind: "tool", input: { command } });
const entry = (id, decision, pattern, over = {}) => ({ id, role: "implementer", pattern, decision, source: "entries", ...over });
const ask = (command, grants = [], over = {}, role = "implementer") => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants, request: bash(command), ctx: { ...ctx, ...over } });
const NOW = Date.parse("2026-12-26T10:00:00Z");

test("contract: AC-1: a Tier 0 invariant beats a local allow entry, a grant and a configured allow rule", () => {
  const d = ask("gh pr merge 1", [entry("e1", "allow", "gh pr merge *"), { id: "g1", role: "*", pattern: "gh pr merge *" }], { rules: [{ match: "command gh pr merge *", decision: "allow" }] });
  assert.equal(d.decision, "deny");
  assert.equal(d.tier, 0);
  assert.match(d.rule, /^invariant:/);
});

test("AC-2: the local layer, where the strictest covering item wins, comes before the configured rules and the kit", () => {
  const cmd = "npm view left-pad version";
  const grant = { id: "g1", role: "implementer", pattern: "npm view *", source: "grants" };
  const allow = ask(cmd, [grant]);
  assert.equal(allow.rule, "grant:g1");
  assert.deepEqual([allow.decision, allow.tier, allow.grant], ["approve", 1, "g1"]);
  const deny = ask(cmd, [grant, entry("e-deny", "deny", "npm view *")]);
  assert.deepEqual([deny.decision, deny.rule, deny.response.behavior], ["deny", "entry:e-deny", "deny"]);
  const asked = ask(cmd, [entry("e-ask", "ask", "npm view *"), grant]);
  assert.deepEqual([asked.decision, asked.rule, asked.held], ["pending", "entry:e-ask", "user-ask"]);
  assert.equal(ask(cmd, [entry("e-deny", "deny", "npm view *"), entry("e-ask", "ask", "npm view *")]).rule, "entry:e-deny");
  assert.deepEqual(ask(cmd, [entry("e-allow", "allow", "npm view *")]).rule, "entry:e-allow");
  // An item with no `decision` stays an allow, and a local allow comes before a configured deny.
  assert.equal(ask(cmd, [{ id: "plain", role: "*", pattern: "npm view *" }], { rules: [{ match: "command npm view *", decision: "deny" }] }).rule, "grant:plain");
  // Configured rules come before the kit's: a configured deny stops what the kit allows, and an allow settles what it asks.
  assert.equal(ask("git status", [], { rules: [{ match: "command git status", decision: "deny" }] }).decision, "deny");
  assert.equal(ask(cmd, [], { rules: [{ match: "command npm view *", decision: "allow" }] }).decision, "approve");
});

test("AC-2: the rules of a role come first, then the rules for every role", () => {
  const config = { permissions: { rules: { implementer: [{ match: "command npm view *", decision: "deny" }], "*": [{ match: "command npm view *", decision: "allow" }, { match: "command npm ls", decision: "ask" }] } } };
  assert.deepEqual(roleRules(config, "implementer", NOW).map((r) => r.decision), ["deny", "allow", "ask"]);
  assert.deepEqual(roleRules(config, "verifier", NOW).map((r) => r.decision), ["allow", "ask"]);
  assert.equal(ask("npm view x", [], { rules: roleRules(config, "implementer", NOW) }).decision, "deny");
  assert.equal(ask("npm view x", [], { rules: roleRules(config, "verifier", NOW) }, "verifier").decision, "approve");
});

test("AC-3: an entry or a rule past its until has no effect when the request is decided", () => {
  const items = [entry("e-deny", "deny", "npm view *", { until: "2026-12-26T11:00:00Z" })];
  const rules = [{ match: "command npm ls", decision: "allow", until: "2026-12-26T11:00:00Z" }];
  const config = { permissions: { rules: { implementer: rules } } };
  const decideAt = (now) => ask("npm view x", items, { now });
  assert.equal(decideAt(NOW).rule, "entry:e-deny");
  assert.notEqual(decideAt(NOW + 2 * 3600_000).rule, "entry:e-deny");
  // The same list of rules, a later clock.
  const rule = (now) => ask("npm ls", [], { now, rules }).rule;
  assert.equal(rule(NOW), "rule:command npm ls");
  assert.notEqual(rule(NOW + 2 * 3600_000), "rule:command npm ls");
  assert.equal(roleRules(config, "implementer", NOW).length, 1);
  assert.equal(roleRules(config, "implementer", NOW + 2 * 3600_000).length, 0);
});

test("AC-4: an entry with a provider applies to that provider only", () => {
  const items = [entry("e1", "deny", "npm view *", { provider: "codex" })];
  assert.equal(ask("npm view x", items).rule === "entry:e1", false);
  const codex = decide({ run: { role: "implementer", provider: "codex" }, policy: rolePolicy({}, "implementer"), grants: items, request: bash("npm view x"), ctx });
  assert.equal(codex.rule, "entry:e1");
});

test("AC-4: a joined line with a local ask and a unit a kit rule denies is denied", () => {
  const line = "npm view x && gh pr create --title t";
  const d = ask(line, [entry("e-ask", "ask", line)], {}, "verifier");
  assert.equal(d.decision, "deny");
  assert.notEqual(d.rule, "entry:e-ask");
  // A line the kit does not deny waits for the user.
  const waits = ask("npm view x", [entry("e-ask", "ask", "npm view x")]);
  assert.equal(waits.decision, "pending");
});

test("AC-5: a user ask stays pending with held user-ask under unattended-allow", () => {
  const cmd = "npm view x";
  // Without the ask, unattended-allow settles the wait.
  assert.equal(ask(cmd, [], { unattended: true }).rule, "unattended-allow");
  const local = ask(cmd, [entry("e-ask", "ask", "npm view *")], { unattended: true });
  assert.deepEqual([local.decision, local.held, local.rule], ["pending", "user-ask", "entry:e-ask"]);
  const configured = ask(cmd, [], { unattended: true, rules: [{ match: "command npm view *", decision: "ask" }] });
  assert.deepEqual([configured.decision, configured.held, configured.tier], ["pending", "user-ask", 1]);
  // A deny never yields either.
  assert.equal(ask(cmd, [entry("e-deny", "deny", "npm view *")], { unattended: true }).decision, "deny");
  // The kit's own wait has no `user-ask`.
  assert.notEqual(ask("pip install x", [], { unattended: true }).held, "user-ask");
});

test("AC-6: a preapproval leaves out a rule with until, and a tool an ask or deny rule or entry can match", () => {
  const allow = (m, over = {}) => ({ match: m, decision: "allow", ...over });
  assert.deepEqual(preapprovedTools([allow("mcp figma/whoami"), allow("mcp figma/a", { until: "2099-01-01T00:00:00Z" })]), [{ kind: "mcp", server: "figma", tool: "whoami" }]);
  assert.deepEqual(preapprovedTools([allow("mcp figma/whoami"), { match: "mcp figma/*", decision: "ask" }]), []);
  assert.deepEqual(preapprovedTools([allow("mcp figma/whoami"), { match: "mcp figma/whoami", decision: "deny" }]), []);
  assert.equal(preapprovedTools([allow("mcp figma/whoami")], { blocks: (s, t) => `${s}/${t}` === "figma/whoami" }).length, 0);
  assert.equal(preapprovedTools([allow("mcp figma/whoami"), { match: "mcp other/*", decision: "ask" }]).length, 1);
});

test("AC-8: explain, replay and the rule list show the entries the engine uses", () => {
  const config = { root: "/r", permissions: { rules: { "*": [{ match: "command npm ls", decision: "allow" }] } } };
  const grants = [entry("e-deny", "deny", "npm view *"), entry("e-ask", "ask", "npm audit *")];
  const e = explain({ config: { ...config, commands: {}, checks: {} }, grants, role: "implementer", command: "npm view x", cwd: "/r/.worktrees/issue-1", state: null });
  assert.deepEqual([e.decision, e.rule], ["deny", "entry:e-deny"]);
  const rows = effectiveRules({ config, grants, role: "implementer" }).entries;
  const local = rows.filter((r) => r.layer === "entry");
  assert.deepEqual(local.map((r) => [r.decision, r.pattern]), [["deny", "npm view *"], ["ask", "npm audit *"]]);
  assert.ok(rows.some((r) => r.layer === "config" && r.pattern === "command npm ls" && /any role/.test(r.note)));
});

test("a local ask or deny entry also matches each command of a joined line; an allow entry does not", () => {
  const line = "git status && npm view x";
  const asked = ask(line, [entry("e-ask", "ask", "npm view *")], { unattended: true });
  assert.deepEqual([asked.decision, asked.rule, asked.held], ["pending", "entry:e-ask", "user-ask"]);
  const denied = ask(line, [entry("e-deny", "deny", "npm view *")]);
  assert.deepEqual([denied.decision, denied.rule], ["deny", "entry:e-deny"]);
  assert.notEqual(ask(line, [entry("e-allow", "allow", "npm view *")]).rule, "entry:e-allow");
});

test("a user ask that is also held for another reason keeps the userAsk flag", () => {
  const d = ask("touch /elsewhere/file", [entry("e-ask", "ask", "touch *")], { unattended: true });
  assert.deepEqual([d.decision, d.held, d.userAsk], ["pending", "escapes-worktree", true]);
  const configured = ask("touch /elsewhere/file", [], { unattended: true, rules: [{ match: "command touch *", decision: "ask" }] });
  assert.deepEqual([configured.decision, configured.userAsk], ["pending", true]);
  assert.equal(ask("touch /elsewhere/file", [], { unattended: true }).userAsk, undefined);
});

test("rules for every role and active only count for the Skill allow override and for preapproval", () => {
  const config = { permissions: { rules: { "*": [{ match: "skill configured", decision: "ask" }] } } };
  assert.equal(skillAllowOverridden(config, "verifier"), true);
  assert.equal(skillAllowOverridden({ permissions: { rules: { "*": [{ match: "skill configured", decision: "ask", until: "2000-01-01T00:00:00Z" }] } } }, "verifier"), false);
  assert.deepEqual(preapprovedTools([{ match: "mcp paseo/cancel_agent", decision: "allow" }, { match: "mcp paseo/list_agents", decision: "allow" }]), [{ kind: "mcp", server: "paseo", tool: "list_agents" }]);
});
