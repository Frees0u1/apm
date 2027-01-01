// The provider registry (workflow/lib/providers/): identity facts defined once, read through providerFor.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { KNOWN_PROVIDERS } from "../shared/config-schema.mjs";
import { PROVIDER_ALIASES, providerOf } from "../shared/provider-of.mjs";
import { KIT_ROOT, parseConfig } from "../workflow/lib/config.mjs";
import { alignMode } from "../workflow/lib/engine/recovery.mjs";
import { usageProviderId } from "../workflow/lib/engine/models.mjs";
import { paseoBackend } from "../workflow/lib/engine/backends/test-support.mjs";
import { COMPILED_PROVIDERS } from "../workflow/lib/policy.mjs";
import { applyPermissionMode, PROVIDERS, settingsFiles } from "../workflow/lib/providers.mjs";
import { pathEnvFile } from "../workflow/lib/identity.mjs";
import { acceptsOutputSchema, BYPASS_MODES, canRunBrowser, capabilityGaps, PROFILE_PROVIDERS, PROVIDER_IDS, paseoModeAlias, providerFor, sessionMcpHttpDrop, sessionMcpSupport, WORKTREE_SETTINGS } from "../workflow/lib/providers/index.mjs";
import { mcpSessionServersCheck, policiesCheck, providerCapabilitiesCheck } from "../workflow/lib/preflight.mjs";
import { supportsLocalPermissions } from "../workflow/lib/permissions.mjs";

const template = fs.readFileSync(path.join(KIT_ROOT, "templates", "apm.example.yml"), "utf8");
const baseConfig = { ...parseConfig(template.replace("[octocat]", "[alice]")).config, root: "/r" };
const withProviders = (providers) => ({ ...baseConfig, dispatch: { ...baseConfig.dispatch, provider: providers[0], providers, roles: {} }, review: { ...baseConfig.review, providers: [] } });

test("registry: the provider ids agree with the config schema, and an unknown provider has no adapter", () => {
  assert.deepEqual(PROVIDER_IDS, KNOWN_PROVIDERS);
  for (const id of PROVIDER_IDS) assert.equal(providerFor(id).id, id);
  assert.equal(providerFor("my-custom-agent"), null);
  assert.equal(usageProviderId("my-custom-agent"), "my-custom-agent", "a profile-only provider keeps its own id as the usage key");
});

test("registry: the board's provider aliases cover every adapter whose usage id differs from its id", () => {
  for (const id of PROVIDER_IDS) assert.equal(providerOf(usageProviderId(id)), id, `${id} reads back from its usage id`);
  const differing = Object.fromEntries(PROVIDER_IDS.filter((id) => usageProviderId(id) !== id).map((id) => [usageProviderId(id), id]));
  assert.deepEqual({ ...PROVIDER_ALIASES }, differing);
});

test("registry: usage ids, mode words and local profiles match the values the callers had before", () => {
  assert.deepEqual(Object.fromEntries(PROVIDER_IDS.map((id) => [id, usageProviderId(id)])), { claude: "claude", codex: "codex", agy: "antigravity", codebuddy: "codebuddy-code", opencode: "opencode", muse: "muse" });
  assert.deepEqual(Object.fromEntries(PROVIDER_IDS.map((id) => [id, providerFor(id).modes.cli ?? null])), {
    claude: { "accept-edits": "acceptEdits", auto: "auto", plan: "plan" },
    codex: null,
    agy: { "accept-edits": "accept-edits", auto: "auto", plan: "plan" },
    codebuddy: { "accept-edits": "acceptEdits", auto: "auto", plan: "plan" },
    opencode: null,
    muse: null,
  });
  assert.deepEqual(Object.fromEntries(PROVIDER_IDS.map((id) => [id, providerFor(id).supervisorMode ?? null])), {
    claude: "default", codex: null, agy: null, codebuddy: "default", opencode: null, muse: null,
  });
  assert.equal(paseoModeAlias("opencode", "accept-edits"), "build");
  assert.equal(paseoModeAlias("muse", "accept-edits"), "promptUnmatched");
  assert.equal(paseoModeAlias("muse", "plan"), "promptUnmatched", "muse has no delivered rules in Paseo, so a read-only deny would refuse the shell reads a verifier needs; the broker denies its write caps");
  assert.equal(paseoModeAlias("claude", "accept-edits"), null);
  assert.deepEqual(WORKTREE_SETTINGS, [".claude/settings.local.json", ".codex/rules/**", ".codebuddy/settings.local.json"]);
  assert.deepEqual([...PROFILE_PROVIDERS].sort(), ["agy", "claude", "codebuddy", "codex", "muse"]);
  assert.deepEqual([...COMPILED_PROVIDERS].sort(), ["agy", "claude", "codebuddy", "codex", "muse"]);
  assert.deepEqual(settingsFiles("claude", "/r", "/h"), ["/h/.claude/settings.json", "/r/.claude/settings.json", "/r/.claude/settings.local.json"]);
});

test("registry: the command tables read the CLI mode mapping from the adapter", () => {
  assert.deepEqual(applyPermissionMode(PROVIDERS.claude.command, PROVIDERS.claude, "auto").slice(-2), ["--permission-mode", "auto"]);
  assert.deepEqual(applyPermissionMode(PROVIDERS.agy.command, PROVIDERS.agy, "plan").slice(-2), ["--mode", "plan"]);
  assert.equal(PROVIDERS.muse.permissionModes, undefined);
  assert.equal(supportsLocalPermissions(["agy", "-p", "x"], "agy"), false, "agy has no local-profile binary");
  assert.equal(supportsLocalPermissions(["my-agent"], "my-agent"), false, "a provider without an adapter has no local profile");
});

test("registry: the bypass modes are the union of every adapter's", () => {
  assert.deepEqual([...BYPASS_MODES].sort(), ["allowAll", "bypassPermissions", "danger-full-access", "full-access", "fullAccess"]);
  for (const id of PROVIDER_IDS) for (const m of providerFor(id).modes.bypass) assert.ok(BYPASS_MODES.has(m));
});

// The bypass union changes three callers: tick records muse allowAll, create refuses muse's allowAll, recovery never restores fullAccess.
test("bypass union: paseo create refuses muse allowAll, which only recovery's list named before", async () => {
  const api = {
    providers: {
      listModels: async () => ({ models: [{ id: "muse-spark-1.3", isDefault: true }] }),
      listModes: async () => ({ modes: [{ id: "allowAll", isDefault: true }, { id: "onRequest" }] }),
    },
    agents: { create: async () => ({ id: "a", cwd: "/w", workspaceId: "w" }), list: async () => ({ entries: [], pageInfo: {} }) },
    workspaces: { ref: () => ({ refresh: async () => null }) },
  };
  const b = paseoBackend(api);
  const base = { provider: "muse", prompt: "x", title: "t", labels: {}, metadata: {}, cwd: "/w" };
  await assert.rejects(b.create({ ...base, mode: "plan" }), /bypass permission mode/, "a mapped mode the daemon does not offer falls to the default, allowAll");
  const defaultOnly = paseoBackend({ ...api, providers: { ...api.providers, listModes: async () => ({ modes: [{ id: "allowAll", isDefault: true }] }) } });
  await assert.rejects(defaultOnly.create({ ...base, mode: "auto" }), /default bypass permission mode "allowAll"/);
});

test("bypass union: recovery does not align a run to fullAccess, which its own list missed", async () => {
  const switched = [];
  const backend = (id) => ({ sessionModeId: async () => id, setMode: async (_h, m) => (switched.push(m), { modeId: m }) });
  const engine = { dir: os.tmpdir(), now: () => 0 };
  const run = { run: "r1", provider: "codex", permission: { mode: "x" }, backend: { agentId: "a" } };
  assert.equal(await alignMode(engine, backend("fullAccess"), run), null);
  assert.deepEqual(switched, []);
});

test("capabilities: a provider with no compiler is named broker-only, in doctor's check and the preflight policies detail", () => {
  assert.deepEqual(capabilityGaps("claude"), {});
  assert.deepEqual(capabilityGaps("opencode"), { rules: "broker-only", paths: "broker-only", sandbox: "broker-only", engineRules: "broker-only" });
  assert.deepEqual(capabilityGaps("agy"), { engineRules: "broker-only" });
  assert.deepEqual(capabilityGaps("muse"), { paths: "broker-only", engineRules: "broker-only" });
  assert.deepEqual(capabilityGaps("codex"), { paths: "broker-only", projectRules: "broker-only", browser: "escalate" });
  for (const id of ["claude", "codebuddy", "agy", "muse", "opencode"]) assert.equal(providerFor(id).capabilities.browser, "supported", `${id} can run a browser`);
  assert.equal(canRunBrowser("codex"), true, "codex runs a browser outside its sandbox after the broker approves (#2466)");
  assert.equal(canRunBrowser("agy:pool"), true, "a target reads its base provider");
  assert.equal(canRunBrowser("my-custom-agent"), true, "an unknown provider is allowed");
  assert.deepEqual(capabilityGaps("my-custom-agent"), {});

  const clean = providerCapabilitiesCheck(withProviders(["claude"]));
  assert.deepEqual([clean.id, clean.ok], ["provider.capabilities", true]);

  const gaps = providerCapabilitiesCheck(withProviders(["claude", "opencode", "agy", "my-custom-agent"]));
  assert.deepEqual([gaps.ok, gaps.level], [false, "warn"]);
  assert.match(gaps.detail, /opencode: rules broker-only, paths broker-only, sandbox broker-only, engineRules broker-only \(no compiled profile\)/);
  assert.match(gaps.detail, /agy: engineRules broker-only/);
  assert.match(gaps.detail, /my-custom-agent: not a built-in provider/);
  assert.doesNotMatch(gaps.detail, /claude:/);

  const policies = policiesCheck(withProviders(["claude", "opencode"]), "/r", "/h");
  assert.match(policies.detail, /every role compiles for claude; no compiler, broker-only: opencode/);
});

test("sessionMcp: every adapter declares it, capabilityGaps leaves it out, and mcp.sessionServers warns only with enabled servers", () => {
  for (const id of ["claude", "codex", "codebuddy", "agy", "muse", "opencode"]) {
    assert.ok(["supported", "unsupported", "unknown"].includes(providerFor(id).capabilities.sessionMcp), `${id} declares sessionMcp`);
    assert.equal(capabilityGaps(id).sessionMcp, undefined, `${id}: sessionMcp is no capability gap`);
  }
  assert.equal(sessionMcpSupport("my-custom-agent"), "unknown");
  assert.equal(sessionMcpSupport("agy:pool"), providerFor("agy").capabilities.sessionMcp, "a target reads its base provider");

  // AC-1, AC-2: the recorded values and the ACP http fact.
  for (const id of ["claude", "codex", "opencode", "agy"]) assert.equal(sessionMcpSupport(id), "supported", id);
  for (const id of ["codebuddy", "muse"]) assert.equal(sessionMcpSupport(id), "unknown", `${id}: no evidence`);
  assert.deepEqual(PROVIDER_IDS.filter((id) => sessionMcpHttpDrop(id) === "may-drop"), ["agy"]);
  assert.equal(sessionMcpHttpDrop("agy:pool"), "may-drop");
  assert.equal(sessionMcpHttpDrop("my-custom-agent"), null);

  const base = withProviders(["claude", "codebuddy"]);
  assert.equal(mcpSessionServersCheck(base), null, "no mcp.servers: no line");
  assert.equal(mcpSessionServersCheck({ ...base, mcp: { servers: { off: { type: "http", url: "https://x.example/mcp", enabled: false } } } }), null, "a disabled server counts for nothing");
  assert.deepEqual(providerCapabilitiesCheck(base).detail, providerCapabilitiesCheck({ ...base, mcp: { servers: { a: { type: "stdio", command: "x" } } } }).detail, "provider.capabilities does not change with mcp.servers");

  const warn = mcpSessionServersCheck({ ...base, mcp: { servers: { tracker: { type: "http", url: "https://x.example/mcp" }, local: { type: "stdio", command: "x" } } } });
  assert.deepEqual([warn.id, warn.ok, warn.level], ["mcp.sessionServers", false, "warn"]);
  assert.match(warn.detail, /codebuddy: sessionMcp unknown; servers not applied: tracker, local/);
  assert.doesNotMatch(warn.detail, /claude/, "a supported provider has no line");
  assert.doesNotMatch(warn.detail, /drop/, "no ACP provider: no http line");

  // AC-6: a supported provider warns only for the ACP http fact, and only with an enabled http/sse server.
  const acp = withProviders(["claude", "agy:pool"]);
  const http = mcpSessionServersCheck({ ...acp, mcp: { servers: { tracker: { type: "http", url: "https://x.example/mcp" }, local: { type: "stdio", command: "x" }, off: { type: "sse", url: "https://y.example/sse", enabled: false } } } });
  assert.equal(http.ok, false);
  assert.equal(http.detail, "agy: Paseo can drop the http servers tracker when the agent does not accept http");
  assert.equal(mcpSessionServersCheck({ ...acp, mcp: { servers: { local: { type: "stdio", command: "x" } } } }).ok, true, "stdio only: no warning on supported providers");
});

test("adapter facts replace the provider-name branches", () => {
  assert.equal(acceptsOutputSchema("codex"), true);
  for (const id of ["claude", "antigravity", "codebuddy-code", "muse", "unknown"]) assert.equal(acceptsOutputSchema(id), false);
  const quota = providerFor("agy").quota;
  assert.equal(quota.pooled, true);
  assert.equal(quota.pool(quota.banner.exec("Third-party quota reached. Please upgrade your subscription to increase your limits.")[0]), "agy:claude-gpt");
  const museQuota = providerFor("muse").quota;
  assert.equal(museQuota.pooled, false);
  assert.match("API error 429 [request_id=1d556ab1]: Subscription quota exhausted. Your usage window resets at 2026-12-14T11:47:12Z. (rate_limit_error)", museQuota.banner);
  assert.equal(museQuota.pool(museQuota.banner.exec("Subscription quota exhausted")[0]), null);
  assert.equal(providerFor("claude").quota, undefined);
  assert.equal(pathEnvFile("claude"), ".claude/settings.local.json");
  for (const id of ["codebuddy", "agy", "codex", "nope", undefined]) assert.equal(pathEnvFile(id), null);
  assert.equal(providerFor("muse").asyncQuestion({ kind: "question", name: "request_user_input" }), true, "muse's request_user_input duplicates the report channel");
  assert.equal(providerFor("muse").asyncQuestion({ kind: "question", name: "other" }), false);
  assert.equal(providerFor("muse").mcp.probe.command, "muse", "muse has an MCP inventory like the other providers");
  assert.equal(providerFor("agy").modes.bypass.includes("full-access"), true, "antigravity full-access is a bypass mode");
  assert.equal(providerFor("agy").asyncQuestion({ kind: "question", name: "ask_question" }), true, "agy's ask_question duplicates the report channel");
  assert.equal(providerFor("agy").asyncQuestion({ kind: "question", name: "other" }), false);
  assert.equal(providerFor("agy").tools.shell.includes("run_command"), true, "agy 1.5.30 shell tool name");
  assert.equal(providerFor("claude").keepsModelFrontmatter, true);
  assert.equal(providerFor("codex").keepsModelFrontmatter, undefined);
});
