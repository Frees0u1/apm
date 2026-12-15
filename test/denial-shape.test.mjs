import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertPublicText } from "../server/github-privacy.mjs";
import { formatDenials, MAX_DENIAL_COMMAND_LENGTH, normalizeDenialShape, sanitizeDenialText } from "../workflow/lib/denial-shape.mjs";
import { denialsClause, evidenceText } from "../workflow/lib/engine/evidence.mjs";
import { slimRun } from "../workflow/lib/engine/panel.mjs";
import { onPermission } from "../workflow/lib/engine/permissions.mjs";
import { createRun, newRun, readRun, transition } from "../workflow/lib/engine/runs.mjs";
import { openStallDecisions } from "../workflow/lib/engine/stalled.mjs";
import { stateOf } from "../workflow/lib/engine/state/index.mjs";
import { route } from "../workflow/lib/engine/tick.mjs";
import { replayRequests } from "../workflow/lib/explain.mjs";
import { permissionStats } from "../workflow/lib/stats.mjs";
import { eventText, rowOfRecord } from "../shared/panel.ts";

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "apm-denial-shape-"));

test("normalizeDenialShape emits closed-allowlist shapes and drops arguments, paths, and substitutions", () => {
  assert.equal(normalizeDenialShape({ kind: "command", command: "git fetch origin refs/heads/secret-branch" }, { cap: "git" }), "git fetch");
  assert.equal(normalizeDenialShape({ kind: "command", command: "git -C /Users/alice/repo checkout --detach abc1234" }, { cap: "git" }), "git checkout --detach");
  assert.equal(normalizeDenialShape({ kind: "command", command: "git push --force origin main" }, { cap: "push" }), "git push --force");
  assert.equal(normalizeDenialShape({ kind: "command", command: "node -e 'console.log(process.env.GH_TOKEN)'" }, { cap: "write" }), "node -e");
  assert.equal(normalizeDenialShape({ kind: "command", command: "echo secret > /Users/alice/.env" }, { cap: "write", rule: "policy:read-only/no-write" }), "shell redirect");
  assert.equal(normalizeDenialShape({ kind: "command", command: "apm-flow merge 42 --squash" }, { cap: "gh-write" }), "apm-flow merge");
  assert.equal(normalizeDenialShape({ kind: "command", command: "apm-flow profile use prod-secret" }, { cap: "admin" }), "apm-flow profile use");
  assert.equal(normalizeDenialShape({ kind: "read", path: "/Users/alice/.ssh/id_rsa" }, { cap: "read" }), "Read");
  assert.equal(normalizeDenialShape({ kind: "edit", path: "/Users/alice/repo/.env" }, { cap: "write" }), "Edit");
  assert.equal(normalizeDenialShape({ kind: "mcp", server: "paseo", tool: "respond_to_permission" }, {}), "mcp paseo/respond_to_permission");
  assert.equal(normalizeDenialShape({ kind: "other", subject: "question: secret?" }, { rule: "report-question" }), "question");
  assert.equal(normalizeDenialShape({ kind: "command", command: "cd /Users/alice/repo && git push origin main" }, { cap: "push" }), "cd && git push");
  assert.equal(normalizeDenialShape({ kind: "command", command: "git status && git fetch origin secret-branch" }, { cap: "git" }), "git status && git fetch");
  assert.equal(normalizeDenialShape({ kind: "command", command: "cd /Users/alice/repo && custom-secret-tool --token=ghp_12345" }, { cap: "network" }), "cd && unrecognized command (network)");
});

test("normalizeDenialShape normalizes unknown, unparseable, and over-long commands to unrecognized command (<cap>)", () => {
  assert.equal(normalizeDenialShape({ kind: "command", command: "custom-secret-tool --token=ghp_12345" }, { cap: "network" }), "unrecognized command (network)");
  assert.equal(normalizeDenialShape({ kind: "command", command: "custom-secret-tool --foo" }, { cap: null }), "unrecognized command (unknown)");
  assert.equal(normalizeDenialShape({ kind: "command", command: "git fetch 'unterminated quote" }, { cap: "git" }), "unrecognized command (git)");
  const overlong = `git fetch ${"a".repeat(MAX_DENIAL_COMMAND_LENGTH + 10)}`;
  assert.equal(normalizeDenialShape({ kind: "command", command: overlong }, { cap: "git" }), "unrecognized command (git)");
});

test("sanitizeDenialText and formatDenials scrub private content via server/github-privacy.mjs", () => {
  assert.equal(sanitizeDenialText("/Users/alice/secret"), "unrecognized command (redacted)");
  assert.equal(sanitizeDenialText("ghp_abcdefghijklmnopqrstuvwxyz1234567890"), "unrecognized command (redacted)");
  assert.equal(formatDenials([{ shape: "git fetch", rule: "policy:read-only/no-git" }]), "`git fetch` (policy:read-only/no-git)");
  assert.equal(formatDenials([{ shape: "/Users/alice/leak", rule: "rule:test" }]), "`unrecognized command (redacted)` (rule:test)");
});

test("denied permission events record normalized shape, run.denials flows to failure reason, card, panel, and leaks no private fragments", () => {
  const dir = tmpDir();
  const state = stateOf(dir);
  const now = () => Date.parse("2026-12-15T12:00:00Z");
  const config = { root: dir, maintainers: ["alice"], permissions: { rules: {} }, dispatch: { provider: "agy:gemini", providers: ["agy:gemini"] } };
  const engine = { dir, state, config, now, repo: "acme/widgets" };

  const run = createRun(state, newRun({
    role: "verifier", phase: "verify", ref: { issue: 777, pr: 888 },
    provider: "agy:gemini", model: "gemini", cwd: dir,
    backend: { kind: "paseo", agentId: "agent-1" },
  }, now()), now());
  transition(state, run.run, "starting", {}, now());
  transition(state, run.run, "running", {}, now());

  const homePath = "/Users/alice/private-secrets/id_rsa";
  const token = "ghp_abcdefghijklmnopqrstuvwxyz1234567890";
  const longArg = "Z".repeat(MAX_DENIAL_COMMAND_LENGTH + 50);
  const cmdSub = "$(cat ~/.ssh/id_rsa)";

  const adversarialCommands = [
    `git push origin main --repo ${homePath}`,
    `gh pr merge 888 --body "${token}"`,
    `apm-flow merge 888 ${longArg}`,
    `git push origin ${cmdSub}`,
  ];

  for (let i = 0; i < adversarialCommands.length; i++) {
    const req = { id: `req-${i}`, name: "Bash", kind: "tool", input: { command: adversarialCommands[i] } };
    const d = onPermission(engine, { run: run.run }, req, { worktree: dir, repo: dir });
    assert.equal(d.decision, "deny");
  }

  // Also record a pending permission to verify explain.mjs and stats.mjs compatibility.
  const pendingReq = { id: "req-pending", name: "Bash", kind: "tool", input: { command: "npm view lodash" } };
  const pd = onPermission(engine, { run: run.run }, pendingReq, { worktree: dir, repo: dir });
  assert.equal(pd.decision, "pending");

  // 1. Event log stores normalized shapes for deny, raw subject for pending.
  const permEvents = state.events.read({ kind: "permission" });
  const deniedEvents = permEvents.filter((e) => e.decision === "deny");
  assert.equal(deniedEvents.length, adversarialCommands.length);
  assert.deepEqual(deniedEvents.map((e) => e.subject), [
    "git push",
    "gh pr merge",
    "unrecognized command (unknown)",
    "git push",
  ]);
  const pendingEvents = permEvents.filter((e) => e.decision === "pending");
  assert.equal(pendingEvents.length, 1);
  assert.equal(pendingEvents[0].subject, "npm view lodash");

  // explain.mjs and stats.mjs remain compatible.
  const replayed = replayRequests(dir);
  assert.ok(replayed.requests.some((r) => r.ev.decision === "pending" && r.request.input.command === "npm view lodash"));
  const pStats = permissionStats(permEvents);
  assert.equal(pStats.total.denied, adversarialCommands.length);
  assert.equal(pStats.total.pending, 1);

  // 2. Run ends no_report -> failure reason, stall decision card, and panel RunRow carry normalized denials.
  transition(state, run.run, "running", {}, now());
  transition(state, run.run, "ended", {}, now());
  transition(state, run.run, "no_report", { note: "no report" }, now());
  const updated = readRun(state, run.run);
  assert.ok(Array.isArray(updated.denials) && updated.denials.length >= 2);
  assert.ok(denialsClause(updated).includes("git push"));
  assert.ok(evidenceText(updated).includes("broker denied"));

  route(engine, [updated], null);
  const opened = openStallDecisions(engine, null, now());
  assert.equal(opened.length, 1);
  const card = state.decisions.get(opened[0]);
  assert.ok(card.question.includes("broker denied"));
  assert.ok(card.question.includes("git push"));
  assert.ok(Array.isArray(card.facts.failure.denials) && card.facts.failure.denials.length >= 2);

  // Panel / shared contract
  const slim = slimRun(updated, engine);
  assert.deepEqual(slim.denials, updated.denials);
  const row = rowOfRecord(updated);
  assert.ok(row && Array.isArray(row.denials) && row.denials.length === updated.denials.length);
  assert.equal(eventText(deniedEvents[0]), `permission deny: git push (${deniedEvents[0].rule})`);

  // 3. AC-4: None of the adversarial fragments appear in failure reason, card, event log, or any GitHub comment text.
  const eventLogRaw = JSON.stringify(state.events.read({}));
  const serializedCard = JSON.stringify(card);
  const failureReason = card.question;
  const githubComment = `[agy] Stalled: ${failureReason}`;
  assertPublicText(githubComment);

  for (const leak of [homePath, token, longArg.slice(0, 200), cmdSub, "private-secrets", "id_rsa"]) {
    assert.ok(!failureReason.includes(leak), `failure reason leaked ${leak}`);
    assert.ok(!serializedCard.includes(leak), `card leaked ${leak}`);
    assert.ok(!eventLogRaw.includes(leak), `event log leaked ${leak}`);
    assert.ok(!githubComment.includes(leak), `GitHub comment leaked ${leak}`);
  }
});
