// Tests for batch MCP authorization (workflow/lib/mcp-auth.mjs) with fake probes and a fake login runner.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { authExitCode, formatAuthPlan, formatAuthResult, planAuth, runAuth } from "../workflow/lib/mcp-auth.mjs";
import { inventoryMcpServers } from "../workflow/lib/mcp.mjs";
import { registerRepo } from "../workflow/lib/repos.mjs";
import { fileURLToPath } from "node:url";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "apm-flow.mjs");

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

// figma is shared by claude, codex and codebuddy and used by two repositories; linear is valid; cloud-run is agy ADC.
function fixture(states = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-mcp-auth-")));
  const repoA = path.join(home, "a");
  const repoB = path.join(home, "b");
  fs.mkdirSync(repoA);
  fs.mkdirSync(repoB);
  const figma = { type: "http", url: "https://mcp.figma.com/mcp" };
  writeFile(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { figma, linear: { type: "http", url: "https://mcp.linear.app/mcp" } } }));
  writeFile(path.join(repoB, ".mcp.json"), JSON.stringify({ mcpServers: { figma } }));
  writeFile(path.join(home, ".codex", "config.toml"), '[mcp_servers.figma-codex]\nurl = "https://mcp.figma.com/mcp"\n');
  writeFile(path.join(home, ".codebuddy", ".mcp.json"), JSON.stringify({ mcpServers: { figma } }));
  writeFile(
    path.join(home, ".gemini", "config", "mcp_config.json"),
    JSON.stringify({ mcpServers: { "cloud-run": { serverUrl: "https://cloudrun.googleapis.com/mcp", authProviderType: "google_credentials" } } })
  );
  const inventory = inventoryMcpServers({
    repos: [
      { slug: "acme/a", path: repoA, source: "registry" },
      { slug: "acme/b", path: repoB, source: "registry" },
    ],
    env: { HOME: home },
    probes: {
      claude: () =>
        new Map([
          ["figma", { authState: states.claudeFigma || "expired" }],
          ["linear", { authState: "valid" }],
        ]),
      codex: () => new Map([["figma-codex", { authState: states.codexFigma || "missing" }]]),
      adc: () => ({ authState: states.adc || "missing" }),
    },
  });
  return inventory;
}

test("a server shared by repositories is authorized once per provider, ADC once for all agy servers", () => {
  const plan = planAuth(fixture());
  const keys = plan.units.map((u) => u.key).sort();
  assert.equal(keys.filter((k) => k.startsWith("claude:")).length, 1);
  assert.equal(keys.filter((k) => k.startsWith("codex:")).length, 1);
  assert.deepEqual(keys.filter((k) => k.startsWith("agy")), ["agy:adc"]);
  const claude = plan.units.find((u) => u.provider === "claude");
  assert.deepEqual(claude.args, ["mcp", "login", "figma"]);
  assert.deepEqual(claude.repositories, ["acme/a", "acme/b"]);
  const codex = plan.units.find((u) => u.provider === "codex");
  assert.deepEqual(codex.args, ["mcp", "login", "figma-codex"]);
  assert.ok(plan.skipped.some((s) => s.server === "linear" && s.reason === "already valid"));
  assert.ok(formatAuthPlan(plan).includes("will authorize:"));
});

test("--expired-only skips valid and unknown servers and leaves them untouched", () => {
  const inventory = fixture({ codexFigma: "valid", adc: "valid" });
  const all = planAuth(inventory);
  assert.ok(all.units.some((u) => u.provider === "codebuddy"), "unknown codebuddy state is a login target by default");
  const plan = planAuth(inventory, { expiredOnly: true });
  assert.deepEqual(plan.units.map((u) => u.provider), ["claude"]);
  assert.ok(plan.skipped.some((s) => s.provider === "codex" && s.reason === "already valid"));
  assert.ok(plan.skipped.some((s) => s.provider === "codebuddy"));
});

test("partial failure: the batch continues, lists what is left and exits non-zero", () => {
  const plan = planAuth(fixture());
  const calls = [];
  const result = runAuth(plan, {
    run: ({ command, args }) => {
      calls.push(`${command} ${args.join(" ")}`);
      return command === "claude" ? { ok: false, reason: "claude exited with 1" } : { ok: true };
    },
  });
  assert.deepEqual(calls.sort(), ["codex mcp login figma-codex", "claude mcp login figma", "gcloud auth application-default login", "muse mcp login figma"].sort());
  assert.deepEqual(result.succeeded.map((u) => u.provider).sort(), ["agy", "codex", "muse"]);
  assert.deepEqual(result.failed.map((u) => u.provider), ["claude"]);
  assert.deepEqual(result.unsupported.map((u) => u.provider), ["codebuddy"]);
  assert.equal(authExitCode(result), 1);
  const text = formatAuthResult(result);
  assert.match(text, /failed: 1/);
  assert.match(text, /click Connect/);
});

test("a throwing runner is a failure, not an abort; all logins succeeding with nothing manual exits 0", () => {
  const plan = planAuth(fixture(), { expiredOnly: true });
  const result = runAuth(plan, {
    run: ({ command }) => {
      if (command === "claude") throw new Error("boom");
      return { ok: true };
    },
  });
  assert.equal(result.failed.length, 1);
  assert.equal(authExitCode(result), 1);
  const ok = runAuth(plan, { run: () => ({ ok: true }) });
  assert.equal(authExitCode(ok), 0);
});

test("--dry-run runs no login and exits 0", () => {
  const plan = planAuth(fixture());
  let ran = 0;
  const result = runAuth(plan, { dryRun: true, run: () => (ran++, { ok: true }) });
  assert.equal(ran, 0);
  assert.equal(result.succeeded.length, 0);
  assert.equal(authExitCode(result), 0);
  assert.match(formatAuthResult(result), /dry run: nothing was changed/);
  assert.match(formatAuthPlan(plan, { dryRun: true }), /would authorize:/);
});

test("cli: apm-flow mcp auth --dry-run lists one login for a server shared by two repositories", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-mcp-auth-cli-")));
  try {
    const env = { ...process.env, HOME: path.join(tmp, "home"), APM_CONFIG_HOME: path.join(tmp, "cfg") };
    for (const name of ["alpha", "beta"]) {
      const dir = path.join(tmp, name);
      fs.mkdirSync(dir, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: dir });
      execFileSync("git", ["remote", "add", "origin", `https://github.com/acme/${name}.git`], { cwd: dir });
      writeFile(path.join(dir, ".github", "apm.example.yml"), "maintainers:\n  - tester\n");
      writeFile(path.join(dir, ".mcp.json"), JSON.stringify({ mcpServers: { shared: { type: "http", url: "https://mcp.shared.example/mcp" } } }));
      registerRepo(dir, { env });
    }
    const out = execFileSync(process.execPath, [BIN, "mcp", "auth", "--dry-run", "--no-probe", "--provider", "claude"], {
      cwd: tmp,
      env,
      encoding: "utf8",
    });
    assert.match(out, /would authorize:/);
    assert.equal(out.match(/claude mcp login shared/g).length, 1);
    assert.match(out, /acme\/alpha, acme\/beta/);
    assert.match(out, /dry run: nothing was changed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("nothing to authorize", () => {
  const plan = planAuth({ servers: [], repositories: [] });
  assert.equal(formatAuthPlan(plan), "no MCP servers need authorization");
  assert.equal(authExitCode(runAuth(plan)), 0);
});
