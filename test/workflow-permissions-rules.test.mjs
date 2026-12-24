// Every command the workflow mandates for a role is allowed, and what no role may do is denied (design 7.5).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { explain } from "../workflow/lib/explain.mjs";
import { rolePrompt } from "../workflow/lib/engine/launcher.mjs";
import { KIT_ROOT } from "../workflow/lib/config.mjs";
import { extractPromptCommands, FORBIDDEN, MANDATED, promptCommandDrift } from "../workflow/lib/named-commands.mjs";

const base = { config: { commands: { test: "npm test", setup: "npm ci" }, root: "/r" }, cwd: "/r/.worktrees/issue-5", state: "/s" };

test("rules: every command the workflow mandates for a role is allowed", () => {
  const gaps = [];
  for (const [role, commands] of Object.entries(MANDATED)) for (const command of commands) {
    const e = explain({ ...base, role, command });
    if (e.decision !== "allow") gaps.push(`${role}: ${command} -> ${e.decision} (${e.rule})`);
  }
  assert.deepEqual(gaps, []);
});

test("rules: what no role may do is denied, by the rule that says so", () => {
  const holes = [];
  for (const [role, commands] of Object.entries(FORBIDDEN)) for (const command of commands) {
    const e = explain({ ...base, role, command });
    if (e.decision !== "deny") holes.push(`${role}: ${command} -> ${e.decision} (${e.rule})`);
  }
  assert.deepEqual(holes, []);
  for (const role of ["verifier", "reviewer", "planner"]) assert.equal(explain({ ...base, role, tool: "Edit", input: { file_path: "/r/.worktrees/issue-5/a.js" } }).decision, "deny", role);
});

test("doctor: rules.gaps names a gap, provider.confine a native bypass and an unattended-allow", async () => {
  const { rulesGapsCheck, providerConfineCheck } = await import("../workflow/lib/doctor.mjs");
  const config = { ...base.config, dispatch: { provider: "claude" } };
  const ok = rulesGapsCheck(config, { cwd: base.cwd, state: "/s" });
  assert.deepEqual([ok.ok, ok.level], [true, "warn"]);
  // A policy without gh-write leaves every command that comments or opens a PR denied for the implementer: a gap.
  const narrowed = { ...config, permissions: { policies: { implement: ["read", "test", "write", "git", "push", "gh-read"] } } };
  const gap = rulesGapsCheck(narrowed, { cwd: base.cwd, state: "/s" });
  assert.equal(gap.ok, false);
  assert.match(gap.detail, /implementer/);
  // Whatever the configured test command is, the gaps check still passes: the implementer is mandated to run it, and
  // the broker classifies the configured command as test.
  assert.equal(rulesGapsCheck({ ...config, commands: { test: "make check" } }, { cwd: base.cwd, state: "/s" }).ok, true);
  const c = providerConfineCheck({ ...config, dispatch: { provider: "claude" } }, { runs: [{ run: "r1", role: "implementer", ref: { issue: 5 }, bypass: "full-access" }], entries: [{ id: "u1", kind: "unattended-allow", role: "implementer", until: "2026-12-08T00:00:00Z" }] });
  assert.equal(c.ok, false);
  assert.match(c.detail, /run r1 \(implementer #5\) is in native full-access/);
  assert.match(c.detail, /unattended-allow u1 for every implementer/);
  // OpenCode and Muse have no compiled profile: the broker alone covers them, and that is no problem to report.
  for (const provider of ["opencode", "muse"]) assert.equal(providerConfineCheck({ ...config, dispatch: { provider } }).ok, true, provider);
});

test("prompt/skill drift: all live prompts and role skills pass, and synthetic mismatches fail", async () => {
  const { rulesGapsCheck } = await import("../workflow/lib/doctor.mjs");
  const config = { ...base.config, dispatch: { provider: "claude" } };
  assert.deepEqual(promptCommandDrift({ root: KIT_ROOT, config, rolePrompt, explain, cwd: base.cwd, state: "/s" }), []);

  assert.deepEqual(extractPromptCommands("Run `git status` and `gh pr view <pr> --json headRefOid`.\nNever run `gh pr merge 5`."), [
    "git status",
    "gh pr view 5 --json headRefOid",
  ]);

  const missingFromMandated = promptCommandDrift({
    root: KIT_ROOT,
    config,
    rolePrompt,
    explain,
    cwd: base.cwd,
    state: "/s",
    sources: { verifier: ["Run `gh issue comment 5 --body hi`."] },
  });
  assert.equal(missingFromMandated.length > 0, true);
  assert.match(missingFromMandated[0], /missing from MANDATED\.verifier/);

  // A command named only in a references/*.md file of apm-work-issue is read, and so checked, by the drift check.
  const refRoot = fs.mkdtempSync(path.join(os.tmpdir(), "apm-drift-"));
  try {
    fs.mkdirSync(path.join(refRoot, "skills", "apm-work-issue", "references"), { recursive: true });
    fs.writeFileSync(path.join(refRoot, "skills", "apm-work-issue", "SKILL.md"), "No command here.\n");
    fs.writeFileSync(path.join(refRoot, "skills", "apm-work-issue", "references", "x.md"), "Run `gh repo archive x`.\n");
    const fromReference = promptCommandDrift({ root: refRoot, config, rolePrompt, explain, cwd: base.cwd, state: "/s" });
    assert.ok(fromReference.some((g) => /implementer prompt\/skill requires `gh repo archive x` which is missing from MANDATED\.implementer/.test(g)), fromReference.join("\n"));
  } finally {
    fs.rmSync(refRoot, { recursive: true, force: true });
  }

  const deniedByRules = rulesGapsCheck(config, {
    cwd: base.cwd,
    state: "/s",
    sources: { planner: ["Run `git push origin main`."] },
  });
  assert.equal(deniedByRules.ok, false);
  assert.match(deniedByRules.detail, /planner/);
});
