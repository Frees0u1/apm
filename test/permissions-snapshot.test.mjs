// Snapshot of what the permission layer produces per provider: compile() for every role x provider, the agy kit spec and
// normalize() on real request shapes of every provider. The adapters own these now (workflow/lib/providers/); the
// recorded fixture pins the output, so a change to a rule or to how a request is read shows up as a diff here.
// Regenerate on purpose with: UPDATE_SNAPSHOT=1 node --experimental-strip-types --import ./test/setup.mjs --test test/permissions-snapshot.test.mjs
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { normalize } from "../workflow/lib/broker.mjs";
import { agyKitSpec, compile, POLICY_ROLES } from "../workflow/lib/policy.mjs";
import { PROVIDER_IDS } from "../workflow/lib/providers/index.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "permissions-snapshot.json");
const config = { checks: { typecheck: "npm run typecheck", lint: "npm run lint", "lint-skills": "npm run lint:skills" }, commands: { test: "npm test", setup: "npm ci" } };
const vars = { worktree: "/w/.worktrees/issue-1", repo: "/w", state: "/s", skills: "/k", gitdir: "/w/.git/worktrees/issue-1", gitcommon: "/w/.git", test: "npm test", setup: "npm ci", home: "/h" };

// Real request shapes, by provider (Paseo AgentPermissionRequest).
const tool = (provider, name, input, extra = {}) => ({ id: "p", provider, name, kind: "tool", input, ...extra });
const acp = (detail) => ({ id: "d", provider: "acp", name: "execute", kind: "tool", title: "`x`", detail });
const REQUESTS = [
  ["claude", tool("claude", "Bash", { command: "git status" })],
  ["claude", tool("claude", "Edit", { file_path: "/w/a.js" })],
  ["claude", tool("claude", "Write", { file_path: "/w/a.js" })],
  ["claude", tool("claude", "NotebookEdit", { notebook_path: "/w/a.ipynb" })],
  ["claude", tool("claude", "Read", { file_path: "/w/a.js" })],
  ["claude", tool("claude", "Grep", { pattern: "x", path: "/w" })],
  ["claude", tool("claude", "WebFetch", { url: "https://x.dev" })],
  ["claude", tool("claude", "WebSearch", { query: "x" })],
  ["claude", tool("claude", "Task", { subagent_type: "Explore", description: "d" })],
  ["claude", tool("claude", "Agent", { subagent_type: "Explore" })],
  ["claude", tool("claude", "Bash", { command: "gh pr view 1" }, { title: "t" })],
  ["codebuddy", acp({ type: "shell", command: "apm-flow doctor --offline" })],
  ["codebuddy", acp({ type: "read", filePath: "/w/a.js" })],
  ["codebuddy", acp({ type: "edit", filePath: "/w/a.js" })],
  ["codebuddy", acp({ type: "write", filePath: "/w/a.js" })],
  ["codebuddy", acp({ type: "search", query: "x" })],
  ["codebuddy", { ...acp({ type: "sub_agent", subAgentType: "Explore" }), name: "task" }],
  ["codebuddy", tool("codebuddy", "Bash", { command: "npm test" })],
  ["codex", tool("codex", "exec_command", { command: ["git", "status"] })],
  ["codex", tool("codex", "exec_command", { command: "npm test" })],
  ["codex", tool("codex", "apply_patch", { path: "/w/a.js" })],
  ["codex", tool("codex", "spawn_agent", { type: "worker" })],
  ["agy", tool("agy", "command", { command: "git status" })],
  ["agy", tool("agy", "read_file", { path: "/w/a.js" })],
  ["agy", tool("agy", "write_file", { path: "/w/a.js" })],
  ["agy", tool("agy", "edit_file", { path: "/w/a.js" })],
  ["agy", tool("agy", "view_file", { path: "/w/a.js" })],
  ["agy", tool("agy", "list_dir", { path: "/w" })],
  ["agy", tool("agy", "search_web", { query: "x" })],
  ["agy", tool("agy", "read_url_content", { url: "https://x.dev" })],
  ["agy", tool("agy", "invoke_subagent", { type: "x" })],
  ["agy", tool("agy", "mcp_agy-fast_fast_batch_search", {})],
  ["muse", tool("muse", "Shell", { command: "git status" })],
  ["muse", tool("muse", "shell", { command: "git status" })],
  ["muse", tool("muse", "Edit", { file_path: "/w/a.js" })],
  ["opencode", tool("opencode", "bash", { command: "git status" })],
  ["opencode", tool("opencode", "edit", { filePath: "/w/a.js" })],
  ["opencode", tool("opencode", "Bash", { command: "git status" })],
  ["claude", tool("claude", "mcp__figma__whoami", {})],
  ["claude", { id: "p", provider: "claude", name: "x", kind: "plan", title: "Plan" }],
  ["unknown", tool("unknown", "Bash", { command: "ls" })],
  ["unknown", tool("unknown", "command", { command: "ls" })],
  ["unknown", tool("unknown", "write_file", { path: "/w/a.js" })],
  ["unknown", tool("unknown", "frobnicate", {})],
];

// The apm-flow commands of a role come from the command manifest, which changes on its own (test/policy-checks.test.mjs
// pins them against the main branch); this snapshot pins what the adapters make of the rest.
const notApm = (rules) => rules.filter((r) => !/apm-flow /.test(r));
const withoutApm = (value) => JSON.parse(JSON.stringify(value, (k, v) => (Array.isArray(v) && v.every((r) => typeof r === "string") && k !== "$comment" ? notApm(v) : v)));

function snapshot() {
  const compiled = {};
  for (const provider of PROVIDER_IDS) for (const role of POLICY_ROLES) compiled[`${provider}/${role}`] = withoutApm(compile(config, role, provider, vars));
  return {
    compiled,
    agyKitSpec: withoutApm(agyKitSpec(config)),
    normalized: REQUESTS.map(([provider, request]) => ({ provider, request, normalized: normalize(request, provider) })),
  };
}

test("permissions snapshot: compile, the agy kit spec and request normalization stay as recorded", () => {
  const now = JSON.parse(JSON.stringify(snapshot()));
  if (process.env.UPDATE_SNAPSHOT) fs.writeFileSync(FIXTURE, `${JSON.stringify(now, null, 2)}\n`);
  assert.deepEqual(now, JSON.parse(fs.readFileSync(FIXTURE, "utf8")));
});
