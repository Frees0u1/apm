// Invariant `agent-config`: no role writes the agent config that a later provider session in the same folder loads and
// trusts (settings, agents, skills, commands, hooks, .codex, the project MCP server files). Reads stay allowed. The broker
// cases are pure; the confinement cases use temp folders only: no provider binary, port or network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { confineWorktree } from "../workflow/lib/engine/confine.mjs";
import { compile, rolePolicy } from "../workflow/lib/policy.mjs";
import { AGENT_CONFIG_DENY } from "../workflow/lib/providers/tool-rules.mjs";
import { TIER0_INVARIANTS } from "../workflow/lib/rules.mjs";

const WT = "/r/.worktrees/issue-1";
const ctx = { worktree: WT, repo: "/r", commands: { test: "npm test" } };
const ask = (role, request, c = ctx) => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants: [], request, ctx: c });
const tool = (name, input) => ({ id: "p1", provider: "claude", name, kind: "tool", input });
const bash = (command) => tool("Bash", { command });
const rule = (role, request) => ask(role, request).rule;

const CONFIG = [".claude/settings.json", ".codebuddy/settings.json", ".codebuddy/settings.local.json", ".mcp.json", "mcp.json", ".codex/config.toml",
  ".codex/agents/x.toml", ".claude/agents/x.md", ".claude/skills/x/SKILL.md", ".claude/commands/x.md", ".claude/hooks/x.sh", ".codebuddy/agents/x.md"];

test("agent-config: an Edit or Write of agent config in the worktree is denied, relative or absolute", () => {
  for (const f of CONFIG) {
    const want = f.endsWith("settings.local.json") ? "invariant:credentials" : "invariant:agent-config";
    for (const p of [f, `${WT}/${f}`]) {
      assert.equal(rule("implementer", tool("Write", { file_path: p, content: "{}" })), want, `Write ${p}`);
      assert.equal(rule("implementer", tool("Edit", { file_path: p, old_string: "a", new_string: "b" })), want, `Edit ${p}`);
    }
  }
});

test("agent-config: a shell write of agent config is denied: cp, mv, tee, a redirect, sed -i, touch, a heredoc, git add", () => {
  for (const f of CONFIG.filter((x) => !x.endsWith("settings.local.json"))) {
    for (const cmd of [`cp /tmp/x ${f}`, `mv x ${f}`, `echo x | tee ${f}`, `echo x > ${f}`, `cat a >> ${WT}/${f}`, `printf x &> ${f}`,
      `sed -i s/a/b/ ${f}`, `touch ${f}`, `cat > ${f} <<'EOF'\n{}\nEOF`, `git add ${f}`, `git checkout main -- ${f}`, `node scripts/x.mjs ${f}`])
      assert.equal(ask("implementer", bash(cmd)).rule, "invariant:agent-config", cmd);
  }
  // The folder itself, a glob in it, and a copy into it.
  for (const cmd of ["mv tmp .claude", "cp -r tmp/. .claude/", "cp x .claude/*.json", "rm -rf .codex", "mkdir -p .codebuddy", "tar -xf x.tar -C .claude",
    "cp x y --target-directory=.claude", "cd .claude && echo x > settings.json", "cd .codex; touch config.toml", "pushd .claude/hooks && touch x.sh",
    "echo x > .CLAUDE/settings.json", "cp x .Claude/Agents/x.md", "echo x > .MCP.JSON"]) assert.equal(rule("implementer", bash(cmd)), "invariant:agent-config", cmd);
});

test("agent-config: a redirect into the local settings file is a credentials deny (the redirect target was not scanned)", () => {
  for (const cmd of ["echo x > .claude/settings.local.json", "cat a >> .codebuddy/settings.local.json", `echo x > ${WT}/.claude/settings.local.json`])
    assert.equal(rule("implementer", bash(cmd)), "invariant:credentials", cmd);
});

test("agent-config: reading agent config, text that names it and ordinary worktree writes keep their decision", () => {
  for (const cmd of ["cat .claude/settings.json", "sed -n 1p .mcp.json", "grep -rn .claude/settings.json workflow", "git diff -- .claude/settings.json",
    "git log -p -- .mcp.json", "ls .claude", 'git commit -m "protect .claude/settings.json"', 'gh pr create --title x --body "no writes to .claude/settings.json or .mcp.json"'])
    assert.equal(ask("implementer", bash(cmd)).decision, "approve", cmd);
  assert.equal(ask("implementer", tool("Read", { file_path: `${WT}/.claude/settings.json` })).decision, "approve");
  assert.equal(ask("verifier", bash("cat .codex/config.toml")).decision, "approve");
  // Other names in the folders, and names that only look alike, are ordinary paths.
  for (const f of ["src/a.js", ".claude/worktrees/a/src/x.js", "docs/claude/settings.json", "x.mcp.json", ".claude-notes/settings.json"]) {
    assert.equal(ask("implementer", tool("Write", { file_path: `${WT}/${f}`, content: "x" })).rule, "rule:write worktree", f);
    assert.notEqual(rule("implementer", bash(`echo x > ${f}`)), "invariant:agent-config", f);
  }
});

test("agent-config: a user skill under the home folder stays readable and runnable; a write there is not this invariant", () => {
  const home = { ...ctx, home: "/h" };
  for (const cmd of ["cp ~/.claude/skills/x/SKILL.md docs/x.md", "cp /h/.claude/skills/x/SKILL.md docs/x.md", "find ~/.claude/skills/s -name '*.py'"])
    assert.notEqual(ask("implementer", bash(cmd), home).rule, "invariant:agent-config", cmd);
  assert.notEqual(ask("implementer", tool("Write", { file_path: "/h/.claude/projects/-r/memory/MEMORY.md", content: "x" }), home).rule, "invariant:agent-config");
});

test("agent-config: every role is denied, the supervisor included; the invariant is listed after credentials", () => {
  for (const role of ["implementer", "setup", "verifier", "reviewer", "planner", "follow-up", "supervisor"])
    assert.equal(rule(role, tool("Edit", { file_path: ".claude/settings.json" })), "invariant:agent-config", role);
  assert.deepEqual(TIER0_INVARIANTS.slice(0, 2).map((i) => i.name), ["credentials", "agent-config"]);
  assert.match(ask("implementer", bash("echo x > .mcp.json")).response.message, /agent config/);
});

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const config = parseConfig(template.replace("[octocat]", "[alice]")).config;
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });

test("agent-config: compiled Claude and CodeBuddy policies deny edits of agent config for every role", () => {
  for (const provider of ["claude", "codebuddy"])
    for (const role of ["implementer", "setup", "reviewer", "verifier", "planner", "follow-up", "supervisor"]) {
      const deny = compile(config, role, provider, {}).settings.permissions.deny;
      for (const r of [...AGENT_CONFIG_DENY, "Edit(**/.claude/settings.json)", "Edit(**/.mcp.json)", "Edit(**/.codex/**)"]) assert.ok(deny.includes(r), `${provider} ${role} ${r}`);
    }
});

test("agent-config: a worker's worktree file carries the edit denies; the primary checkout's file does not", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apm-agent-config-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q");
  git(root, "commit", "-q", "--allow-empty", "-m", "x");
  const wt = path.join(root, "wt");
  git(root, "worktree", "add", "-q", "-b", "agent/issue-3", wt);
  const read = (dir) => JSON.parse(fs.readFileSync(path.join(dir, ".claude", "settings.local.json"), "utf8")).permissions.deny;
  confineWorktree(config, { role: "implementer", provider: "claude" }, wt);
  confineWorktree(config, { role: "supervisor", provider: "claude" }, root, { keepAllow: true });
  for (const r of AGENT_CONFIG_DENY) {
    assert.ok(read(wt).includes(r), `worktree ${r}`);
    assert.ok(!read(root).includes(r), `primary ${r}`);
  }
  assert.ok(read(root).includes("Edit(**/.claude/settings.local.json)"), "the primary checkout keeps its local settings deny");
});
