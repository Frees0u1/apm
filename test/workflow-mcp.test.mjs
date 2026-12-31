// Tests for cross-repository MCP server inventory and auth-state classification (workflow/lib/mcp.mjs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  formatMcpInventory,
  inventoryMcpServers,
  parseClaudeMcpList,
  parseCodexMcpListJson,
  sanitizeUrl,
} from "../workflow/lib/mcp.mjs";
import { parseJsonc, parseToml } from "../workflow/lib/config-formats.mjs";
import { registerRepo } from "../workflow/lib/repos.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(ROOT, "bin", "apm-flow.mjs");

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function initApmRepo(dir, slug) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", `https://github.com/${slug}.git`], { cwd: dir });
  writeFile(path.join(dir, ".github", "apm.example.yml"), "maintainers:\n  - tester\n");
  return fs.realpathSync(dir);
}

test("parseJsonc: strips line/block comments and trailing commas while preserving URLs", () => {
  const input = `{
    // User-scope MCP servers
    "mcpServers": {
      "figma": {
        "type": "http",
        "url": "https://mcp.figma.com/mcp", /* inline comment */
      },
    },
  }`;
  const parsed = parseJsonc(input, "fixture.jsonc");
  assert.equal(parsed.mcpServers.figma.url, "https://mcp.figma.com/mcp");
});

test("parseToml: parses Codex mcp_servers tables, quoted keys, multi-line arrays, multi-line strings and dates", () => {
  const toml = `
# Global comment
model = "gpt-5"
updated_at = 2026-12-07T05:00:00Z
developer_instructions = """
Line 1
Line 2 # not a comment
"""

[mcp_servers.figma]
url = "https://mcp.figma.com/mcp" # trailing comment
enabled = true

[mcp_servers."my.github"]
command = "npx"
args = [
  "-y",
  "@modelcontextprotocol/server-github", # inside array
]
env = { GITHUB_HOST = "https://github.com#frag" }

[mcp_servers.linear]
url = "https://mcp.linear.app/sse"
bearer_token_env_var = "LINEAR_API_KEY"

[mcp_servers.linear.env_http_headers]
X-Workspace = "LINEAR_WORKSPACE"
`;
  const parsed = parseToml(toml, "config.toml");
  assert.equal(parsed.model, "gpt-5");
  assert.equal(parsed.updated_at, "2026-12-07T05:00:00Z");
  assert.equal(parsed.developer_instructions, "Line 1\nLine 2 # not a comment\n");
  assert.equal(parsed.mcp_servers.figma.url, "https://mcp.figma.com/mcp");
  assert.equal(parsed.mcp_servers.figma.enabled, true);
  assert.deepEqual(parsed.mcp_servers["my.github"].args, ["-y", "@modelcontextprotocol/server-github"]);
  assert.equal(parsed.mcp_servers["my.github"].env.GITHUB_HOST, "https://github.com#frag");
  assert.equal(parsed.mcp_servers.linear.bearer_token_env_var, "LINEAR_API_KEY");
  assert.equal(parsed.mcp_servers.linear.env_http_headers["X-Workspace"], "LINEAR_WORKSPACE");
});

test("sanitizeUrl: strips userinfo and sensitive query params without altering normal paths", () => {
  assert.equal(sanitizeUrl("https://user:pass@mcp.example.com/v1/mcp/?token=abc&mode=read"), "https://mcp.example.com/v1/mcp/?mode=read");
  assert.equal(sanitizeUrl("https://mcp.figma.com/mcp/"), "https://mcp.figma.com/mcp");
});

test("parseClaudeMcpList & parseCodexMcpListJson: classify valid, missing, expired and unknown", () => {
  const claudeOut = [
    "Checking MCP server health...",
    "figma: https://mcp.figma.com/mcp (HTTP) - ✓ Connected",
    "notion: https://mcp.notion.com/mcp (HTTP) - ! Needs authentication",
    "slack: https://mcp.slack.com/mcp (HTTP) - ✗ Token expired",
    "broken: https://mcp.broken.test/mcp (HTTP) - ✗ Failed to connect",
  ].join("\n");
  const claudeMap = parseClaudeMcpList(claudeOut);
  assert.equal(claudeMap.get("figma").authState, "valid");
  assert.equal(claudeMap.get("notion").authState, "missing");
  assert.equal(claudeMap.get("slack").authState, "expired");
  assert.equal(claudeMap.get("broken").authState, "unknown");

  const codexJson = JSON.stringify([
    { name: "figma", auth_status: "authenticated" },
    { name: "notion", auth_status: "needs_auth" },
    { name: "slack", auth_status: "expired" },
    { name: "other" },
  ]);
  const codexMap = parseCodexMcpListJson(codexJson);
  assert.equal(codexMap.get("figma").authState, "valid");
  assert.equal(codexMap.get("notion").authState, "missing");
  assert.equal(codexMap.get("slack").authState, "expired");
  assert.equal(codexMap.has("other"), false);

  const museMap = parseCodexMcpListJson(JSON.stringify({ servers: [{ name: "figma", auth: "logged-in" }, { name: "notion", auth: "logged-out" }, { name: "slack", auth: "expired" }, { name: "other" }] }));
  assert.equal(museMap.get("figma").authState, "valid");
  assert.equal(museMap.get("notion").authState, "missing");
  assert.equal(museMap.get("slack").authState, "expired");
  assert.equal(museMap.has("other"), false);
});

test("inventoryMcpServers: de-duplicates shared servers across repos and providers, and classifies all five auth states", () => {
  const tmp = mkTmp("apm-mcp-inv-");
  try {
    const home = path.join(tmp, "home");
    const repoA = path.join(tmp, "repo-a");
    const repoB = path.join(tmp, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    // Claude user-scope + local-scope (repoA)
    writeFile(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          figma: { type: "http", url: "https://mcp.figma.com/mcp/" },
          github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] },
        },
        projects: {
          [repoA]: {
            mcpServers: {
              "local-api": {
                type: "http",
                url: "https://api.internal.test/mcp",
                headers: { Authorization: "Bearer ${INTERNAL_API_TOKEN}" },
              },
            },
          },
        },
      })
    );

    // Codex user-scope: shares figma and github, adds linear with unset bearer_token_env_var
    writeFile(
      path.join(home, ".codex", "config.toml"),
      `
[mcp_servers.figma-codex]
url = "https://mcp.figma.com/mcp"

[mcp_servers.github]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-github"]

[mcp_servers.linear]
url = "https://mcp.linear.app/mcp"
bearer_token_env_var = "LINEAR_TOKEN"
`
    );

    // CodeBuddy user-scope (JSONC) + project-scope in repoB
    writeFile(
      path.join(home, ".codebuddy", ".mcp.json"),
      `{
        // Shared Figma
        "mcpServers": {
          "figma": { "type": "http", "url": "https://mcp.figma.com/mcp", },
        },
      }`
    );
    writeFile(
      path.join(repoB, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "repo-b-oauth": { type: "http", url: "https://mcp.notion.com/mcp" },
        },
      })
    );

    // agy user-scope: Google ADC server + static header server with secret (must not leak)
    writeFile(
      path.join(home, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          "cloud-run": {
            serverUrl: "https://cloudrun.googleapis.com/mcp",
            authProviderType: "google_credentials",
          },
          "static-svc": {
            serverUrl: "https://static.example.com/mcp",
            headers: { Authorization: "Bearer SUPER_SECRET_TOKEN_VALUE" },
          },
        },
      })
    );

    const env = { HOME: home, LINEAR_TOKEN: "" };
    const result = inventoryMcpServers({
      repos: [
        { slug: "acme/repo-a", path: repoA, source: "registry" },
        { slug: "acme/repo-b", path: repoB, source: "registry" },
      ],
      env,
      probes: {
        claude: () =>
          new Map([
            ["figma", { authState: "expired", detail: "token expired" }],
            ["repo-b-oauth", { authState: "valid", detail: "connected" }],
          ]),
        codex: () => new Map([["figma-codex", { authState: "valid", detail: "authenticated" }]]),
        adc: () => ({ authState: "valid", detail: "ADC valid" }),
      },
    });

    assert.equal(result.version, 1);
    assert.deepEqual(result.warnings, []);

    const byName = new Map(result.servers.map((s) => [s.name, s]));

    // 1. figma: de-duplicated across claude, codebuddy, codex; rollup is expired (worst of expired/unknown/valid)
    const figma = byName.get("figma");
    assert.ok(figma);
    assert.deepEqual(figma.providers, ["claude", "codebuddy", "codex"]);
    assert.deepEqual(figma.repositories, ["acme/repo-a", "acme/repo-b"]);
    assert.deepEqual(figma.aliases, ["figma", "figma-codex"]);
    assert.equal(figma.authState, "expired");
    assert.equal(figma.providerStates.claude.authState, "expired");
    assert.equal(figma.providerStates.codex.authState, "valid");
    assert.equal(figma.providerStates.codebuddy.authState, "unknown");

    // 2. github: stdio de-duplicated across claude + codex -> authState none
    const github = byName.get("github");
    assert.ok(github);
    assert.deepEqual(github.providers, ["claude", "codex"]);
    assert.equal(github.authType, "none");
    assert.equal(github.authState, "none");

    // 3. local-api: local scope in repo-a only, missing INTERNAL_API_TOKEN
    const localApi = byName.get("local-api");
    assert.ok(localApi);
    assert.deepEqual(localApi.repositories, ["acme/repo-a"]);
    assert.deepEqual(localApi.scopes, ["local"]);
    assert.equal(localApi.authState, "missing");
    assert.deepEqual(localApi.providerStates.claude.missingEnv, ["INTERNAL_API_TOKEN"]);

    // 4. linear: codex bearer_token_env_var unset -> missing
    const linear = byName.get("linear");
    assert.ok(linear);
    assert.equal(linear.authState, "missing");
    assert.deepEqual(linear.providerStates.codex.missingEnv, ["LINEAR_TOKEN"]);

    // 5. cloud-run: agy google_credentials -> valid via ADC probe
    const cloudRun = byName.get("cloud-run");
    assert.ok(cloudRun);
    assert.equal(cloudRun.authType, "adc");
    assert.equal(cloudRun.authState, "valid");

    // 6. static-svc: static header -> unknown, and secret never leaks
    const staticSvc = byName.get("static-svc");
    assert.ok(staticSvc);
    assert.equal(staticSvc.authState, "unknown");

    // 7. repo-b-oauth: project .mcp.json read by claude (valid), codebuddy (unknown) and muse (unknown) -> rollup unknown
    const repoBOauth = byName.get("repo-b-oauth");
    assert.ok(repoBOauth);
    assert.deepEqual(repoBOauth.providers, ["claude", "codebuddy", "muse"]);
    assert.deepEqual(repoBOauth.repositories, ["acme/repo-b"]);
    assert.equal(repoBOauth.authState, "unknown");
    assert.equal(repoBOauth.providerStates.claude.authState, "valid");
    assert.equal(repoBOauth.providerStates.codebuddy.authState, "unknown");

    // Ensure no secret value appears anywhere in JSON or formatted output.
    const jsonText = JSON.stringify(result);
    const formatted = formatMcpInventory(result);
    assert.ok(!jsonText.includes("SUPER_SECRET_TOKEN_VALUE"));
    assert.ok(!formatted.includes("SUPER_SECRET_TOKEN_VALUE"));
    assert.match(formatted, /figma/);
    assert.match(formatted, /expired/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("inventoryMcpServers: reports repositories with no MCP servers and malformed configs without failing", () => {
  const tmp = mkTmp("apm-mcp-empty-");
  try {
    const home = path.join(tmp, "home");
    const repoEmpty = path.join(tmp, "empty-repo");
    const repoBroken = path.join(tmp, "broken-repo");
    fs.mkdirSync(repoEmpty, { recursive: true });
    fs.mkdirSync(repoBroken, { recursive: true });

    // Malformed .mcp.json in repoBroken
    writeFile(path.join(repoBroken, ".mcp.json"), "{ invalid json");

    const result = inventoryMcpServers({
      repos: [
        { slug: "acme/empty", path: repoEmpty, source: "registry" },
        { slug: "acme/broken", path: repoBroken, source: "registry" },
      ],
      env: { HOME: home },
      probe: false,
    });

    assert.equal(result.servers.length, 0);
    assert.equal(result.repositories.length, 2);
    assert.equal(result.repositories[0].serverCount, 0);
    assert.ok(result.warnings.length >= 1);

    const text = formatMcpInventory(result);
    assert.match(text, /no MCP servers found across 2 repositories/);
    assert.match(text, /repositories with no MCP servers:/);
    assert.match(text, /acme\/empty/);
    assert.match(text, /warnings:/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("inventoryMcpServers: never emits secrets from stdio args, URL fragments or parse errors", () => {
  const tmp = mkTmp("apm-mcp-leak-");
  try {
    const home = path.join(tmp, "home");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    writeFile(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          db: { command: "npx", args: ["-y", "dbsrv", "--password=SECRETPW123", "--token", "SECRETTOK456"] },
          web: { type: "http", url: "https://mcp.example.com/mcp?x=1#frag=SECRETFRAG" },
        },
      }),
    );
    writeFile(path.join(home, ".codex", "config.toml"), "token = SECRETTOML999\n");
    writeFile(path.join(repo, ".mcp.json"), '{ "x": SECRETJSON777');
    const result = inventoryMcpServers({
      repos: [{ slug: "acme/r", path: repo, source: "registry" }],
      env: { HOME: home },
      probe: false,
    });
    const out = JSON.stringify(result) + formatMcpInventory(result);
    for (const s of ["SECRETPW123", "SECRETTOK456", "SECRETFRAG", "SECRETTOML999", "SECRETJSON777"]) {
      assert.ok(!out.includes(s), `${s} leaked`);
    }
    assert.ok(result.servers.length >= 2);
    assert.ok(result.warnings.length >= 1);
    assert.equal(sanitizeUrl("https://a.example/p#frag=X"), "https://a.example/p");
    assert.equal(sanitizeUrl("not a url SECRET"), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("inventoryMcpServers: filters by --provider and --repo, and respects CodeBuddy file priority", () => {
  const tmp = mkTmp("apm-mcp-filter-");
  try {
    const home = path.join(tmp, "home");
    const repoA = path.join(tmp, "repo-a");
    const repoB = path.join(tmp, "repo-b");
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    // CodeBuddy legacy vs recommended: recommended (.mcp.json) wins over mcp.json
    writeFile(
      path.join(home, ".codebuddy", ".mcp.json"),
      JSON.stringify({ mcpServers: { primary: { command: "node", args: ["a.js"] } } })
    );
    writeFile(
      path.join(home, ".codebuddy", "mcp.json"),
      JSON.stringify({ mcpServers: { deprecated: { command: "node", args: ["b.js"] } } })
    );
    writeFile(
      path.join(repoA, ".agents", "mcp_config.json"),
      JSON.stringify({ mcpServers: { agyOnly: { serverUrl: "https://agy.example.com/mcp" } } })
    );

    const cbOnly = inventoryMcpServers({
      providers: ["codebuddy"],
      repos: [
        { slug: "acme/repo-a", path: repoA, source: "registry" },
        { slug: "acme/repo-b", path: repoB, source: "registry" },
      ],
      env: { HOME: home },
      probe: false,
    });
    assert.deepEqual(cbOnly.servers.map((s) => s.name), ["primary"]);

    const repoAOnly = inventoryMcpServers({
      providers: ["agy"],
      repo: "acme/repo-a",
      repos: [
        { slug: "acme/repo-a", path: repoA, source: "registry" },
        { slug: "acme/repo-b", path: repoB, source: "registry" },
      ],
      env: { HOME: home },
      probe: false,
    });
    assert.deepEqual(repoAOnly.servers.map((s) => s.name), ["agyOnly"]);
    assert.deepEqual(repoAOnly.repositories.map((r) => r.slug), ["acme/repo-a"]);

    assert.throws(
      () => inventoryMcpServers({ providers: ["nonexistent"], repos: [], env: { HOME: home }, probe: false }),
      /unknown MCP provider/
    );
    assert.throws(
      () => inventoryMcpServers({ repo: "acme/missing", repos: [], env: { HOME: home }, probe: false }),
      /repository not found/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli: apm-flow mcp list --json --no-probe works from outside any git repo using machine registry", () => {
  const tmp = mkTmp("apm-mcp-cli-");
  try {
    const home = path.join(tmp, "home");
    const cfgHome = path.join(tmp, "apm-cfg");
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside, { recursive: true });

    const repoA = initApmRepo(path.join(tmp, "repo-a"), "acme/alpha");
    const repoB = initApmRepo(path.join(tmp, "repo-b"), "acme/beta");
    const env = { ...process.env, HOME: home, APM_CONFIG_HOME: cfgHome };
    registerRepo(repoA, { env });
    registerRepo(repoB, { env });

    writeFile(
      path.join(repoA, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: { type: "http", url: "https://mcp.shared.example/mcp" },
        },
      })
    );
    writeFile(
      path.join(repoB, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          shared: { type: "http", url: "https://mcp.shared.example/mcp" },
        },
      })
    );

    const out = execFileSync(process.execPath, [BIN, "mcp", "list", "--json", "--no-probe"], {
      cwd: outside,
      env,
      encoding: "utf8",
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.version, 1);
    assert.equal(parsed.repositories.length, 2);
    assert.equal(parsed.servers.length, 1);
    assert.equal(parsed.servers[0].name, "shared");
    assert.deepEqual(parsed.servers[0].providers, ["claude", "codebuddy", "muse"]);
    assert.deepEqual(parsed.servers[0].repositories, ["acme/alpha", "acme/beta"]);
    assert.equal(parsed.servers[0].authState, "unknown");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const MACHINE_SETTINGS = {
  raw: {
    mcp: {
      servers: {
        tracker: { type: "http", url: "https://user:pw@mcp.example.com/mcp?token=SECRETQ&v=1", headers: { Authorization: "SECRET_HEADER_VAR" } },
        local: { type: "stdio", command: "secret-cmd", args: ["--password", "SECRETARG"], env: ["SECRET_ENV_VAR"] },
        off: { type: "http", url: "https://off.example.com/mcp", enabled: false },
      },
    },
    repos: { "o/r": { mcp: { servers: { tracker: { type: "sse", url: "https://repo.example.com/sse" }, extra: { type: "stdio", command: "x" } } } } },
  },
  errors: [],
};
const repoList = [{ slug: "o/r", path: "/nowhere", source: "registry" }, { slug: "o/other", path: "/nowhere2", source: "registry" }];

test("mcp list: machine servers show scope, transport and sanitized URL only, never a secret", () => {
  const all = inventoryMcpServers({ repos: repoList, env: {}, probe: false, settings: MACHINE_SETTINGS });
  assert.equal(all.version, 1);
  assert.deepEqual(all.machineServers.map((s) => [s.name, s.scope, s.repo, s.transport, s.url]), [
    ["extra", "machine", "o/r", "stdio", null],
    ["local", "machine", null, "stdio", null],
    ["tracker", "machine", null, "http", "https://mcp.example.com/mcp?v=1"],
    ["tracker", "machine", "o/r", "sse", "https://repo.example.com/sse"],
  ]);
  for (const s of all.machineServers) assert.deepEqual(Object.keys(s).sort(), ["name", "repo", "scope", "transport", "url"]);
  const text = formatMcpInventory(all);
  assert.match(text, /machine servers \(settings\.yml\):/);
  assert.match(text, /SERVER\s+TRANSPORT\s+URL\s+REPOSITORY/);
  for (const out of [JSON.stringify(all), text]) {
    for (const secret of ["SECRET", "secret-cmd", "user:pw", "off.example.com"]) assert.ok(!out.includes(secret), `${secret} must not appear`);
  }
});

test("mcp list: --repo gives the merged view, and a settings error is a fixed warning", () => {
  const merged = inventoryMcpServers({ repos: repoList, repo: "o/r", env: {}, probe: false, settings: MACHINE_SETTINGS });
  assert.deepEqual(merged.machineServers.map((s) => [s.name, s.repo, s.transport]), [["extra", "o/r", "stdio"], ["local", null, "stdio"], ["tracker", "o/r", "sse"]]);
  const other = inventoryMcpServers({ repos: repoList, repo: "o/other", env: {}, probe: false, settings: MACHINE_SETTINGS });
  assert.deepEqual(other.machineServers.map((s) => [s.name, s.repo]), [["local", null], ["tracker", null]]);

  const bad = inventoryMcpServers({ repos: repoList, env: {}, probe: false, settings: { raw: null, errors: ["bad yaml SECRETLINE"] } });
  assert.deepEqual(bad.machineServers, []);
  assert.deepEqual(bad.warnings, [{ provider: "settings", file: "settings.yml", repo: null, reason: "unreadable settings.yml" }]);
  assert.ok(!JSON.stringify(bad).includes("SECRETLINE"));
});

test("mcp list: an entry with a missing or malformed type is not listed, in JSON and text", () => {
  const settings = {
    raw: {
      mcp: {
        servers: {
          good: { type: "http", url: "https://mcp.example.com/mcp" },
          notype: { url: "https://notype.example.com/mcp" },
          numtype: { type: 5, url: "https://numtype.example.com/mcp" },
          maptype: { type: { leak: "SECRETTYPE" }, url: "https://maptype.example.com/mcp" },
        },
      },
    },
    errors: ["schema error"],
  };
  const res = inventoryMcpServers({ repos: repoList, env: {}, probe: false, settings });
  assert.deepEqual(res.machineServers.map((s) => s.name), ["good"]);
  assert.equal(res.warnings.length, 1, "the schema error is a warning");
  const text = formatMcpInventory(res);
  assert.match(text, /good\s+http/);
  for (const out of [JSON.stringify(res), text]) for (const bad of ["SECRETTYPE", "notype", "numtype", "maptype"]) assert.ok(!out.includes(bad), `${bad} must not appear`);
});

test("mcp list --repo: a disabled repository entry turns off the top-level server of the same name", () => {
  const settings = {
    raw: {
      mcp: { servers: { docs: { type: "http", url: "https://docs.example.com/mcp" }, keep: { type: "stdio", command: "x" } } },
      repos: { "o/r": { mcp: { servers: { docs: { type: "http", url: "https://docs.example.com/mcp", enabled: false } } } } },
    },
    errors: [],
  };
  const forRepo = inventoryMcpServers({ repos: repoList, repo: "o/r", env: {}, probe: false, settings });
  assert.deepEqual(forRepo.machineServers.map((s) => [s.name, s.repo]), [["keep", null]]);
  const other = inventoryMcpServers({ repos: repoList, repo: "o/other", env: {}, probe: false, settings });
  assert.deepEqual(other.machineServers.map((s) => s.name), ["docs", "keep"]);
  const all = inventoryMcpServers({ repos: repoList, env: {}, probe: false, settings });
  assert.deepEqual(all.machineServers.map((s) => [s.name, s.repo]), [["docs", null], ["keep", null]]);
});
