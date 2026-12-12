// Batch-authorize MCP servers across APM repositories (`apm-flow mcp auth`), built on the inventory of mcp.mjs.
// Never reads, stores or prints tokens: login commands run with the terminal attached, the output is the provider's own.
import { spawnSync } from "node:child_process";
import { inventoryMcpServers } from "./mcp.mjs";
import { providerFor } from "./providers/index.mjs";

const LOGIN_STATES = new Set(["missing", "expired", "unknown"]);
const EXPIRED_ONLY_STATES = new Set(["missing", "expired"]);

// A Google Application Default Credentials server (agy google_credentials) logs in through gcloud, not the provider.
const ADC_LOGIN = { command: "gcloud", args: ["auth", "application-default", "login"] };

// The provider's login (its adapter's mcp.login, docs/reports/mcp-authorization-model.md) or why it has none.
function loginFor(provider, name, isAdc) {
  if (isAdc) return { login: ADC_LOGIN, hint: null };
  const mcp = providerFor(provider)?.mcp;
  if (mcp?.login) return { login: { command: mcp.login.command, args: mcp.login.args(name) }, hint: null };
  return { login: null, hint: mcp?.loginHint?.(name) ?? `no login command for ${provider}` };
}

// Turn an inventory into one unit per login to run. A per-user token authorizes a shared server once per provider
// (key provider:server id); one gcloud login covers every Google-credentials server of a provider (key provider:adc).
export function planAuth(inventory, { expiredOnly = false } = {}) {
  const wanted = expiredOnly ? EXPIRED_ONLY_STATES : LOGIN_STATES;
  const repoPaths = new Map((inventory.repositories || []).map((r) => [r.slug, r.path]));
  const units = new Map();
  const skipped = [];

  for (const server of inventory.servers) {
    for (const [provider, ps] of Object.entries(server.providerStates)) {
      const base = { server: server.name, provider };
      if (ps.authType !== "oauth" && ps.authType !== "adc") {
        skipped.push({ ...base, reason: ps.authType === "env" ? "API-key/env auth, not a login" : "no login needed" });
        continue;
      }
      if (ps.disabled) {
        skipped.push({ ...base, reason: "disabled" });
        continue;
      }
      if (!wanted.has(ps.authState)) {
        skipped.push({ ...base, reason: ps.authState === "valid" ? "already valid" : `state ${ps.authState}` });
        continue;
      }
      const isAdc = ps.authType === "adc";
      const key = isAdc ? `${provider}:adc` : `${provider}:${server.id}`;
      let unit = units.get(key);
      if (!unit) {
        const loc = server.locations.find((l) => l.provider === provider);
        const { login, hint } = loginFor(provider, loc?.name || server.name, isAdc);
        unit = {
          key,
          provider,
          servers: [],
          repositories: new Set(),
          command: login ? login.command : null,
          args: login ? login.args : [],
          cwd: (loc?.repo && repoPaths.get(loc.repo)) || null,
          hint,
        };
        units.set(key, unit);
      }
      if (!unit.servers.includes(server.name)) unit.servers.push(server.name);
      for (const r of server.repositories) unit.repositories.add(r);
    }
  }

  return {
    units: [...units.values()].map((u) => ({ ...u, repositories: [...u.repositories].sort() })),
    skipped,
  };
}

function defaultRun({ command, args, cwd }) {
  const r = spawnSync(command, args, { cwd: cwd || undefined, stdio: "inherit" });
  if (r.error) return { ok: false, reason: r.error.code === "ENOENT" ? `${command} not found` : r.error.message };
  return r.status === 0 ? { ok: true } : { ok: false, reason: `${command} exited with ${r.status ?? r.signal}` };
}

// Run the plan. A failed or unsupported unit never stops the batch.
export function runAuth(plan, { dryRun = false, run = defaultRun } = {}) {
  const succeeded = [];
  const failed = [];
  const unsupported = [];
  for (const unit of plan.units) {
    if (!unit.command) {
      unsupported.push(unit);
      continue;
    }
    if (dryRun) continue;
    let res;
    try {
      res = run({ command: unit.command, args: unit.args, cwd: unit.cwd });
    } catch (e) {
      res = { ok: false, reason: e.message };
    }
    if (res?.ok) succeeded.push(unit);
    else failed.push({ ...unit, reason: res?.reason || "login failed" });
  }
  return { dryRun, succeeded, failed, unsupported, skipped: plan.skipped };
}

function describe(u) {
  const repos = u.repositories.length ? `; covers ${u.repositories.join(", ")}` : "";
  return `${u.provider}: ${u.servers.join(", ")}${repos}`;
}

export function formatAuthPlan(plan, { dryRun = false } = {}) {
  const runnable = plan.units.filter((u) => u.command);
  if (!plan.units.length) return "no MCP servers need authorization";
  const lines = [dryRun ? "would authorize:" : "will authorize:"];
  for (const u of runnable) lines.push(`  ${describe(u)}  [${[u.command, ...u.args].join(" ")}]`);
  for (const u of plan.units.filter((x) => !x.command)) lines.push(`  ${describe(u)}  [manual: ${u.hint}]`);
  return lines.join("\n");
}

export function formatAuthResult(result) {
  const lines = [];
  if (result.dryRun) {
    lines.push("dry run: nothing was changed");
  } else {
    lines.push(`authorized: ${result.succeeded.length}`);
    for (const u of result.succeeded) lines.push(`  ${describe(u)}`);
  }
  if (result.failed.length) {
    lines.push(`failed: ${result.failed.length}`);
    for (const u of result.failed) lines.push(`  ${describe(u)} (${u.reason})`);
  }
  if (result.unsupported.length) {
    lines.push(`left to do by hand: ${result.unsupported.length}`);
    for (const u of result.unsupported) lines.push(`  ${describe(u)}: ${u.hint}`);
  }
  if (result.skipped.length) {
    lines.push(`skipped: ${result.skipped.length}`);
    for (const s of result.skipped) lines.push(`  ${s.provider}: ${s.server} (${s.reason})`);
  }
  return lines.join("\n");
}

// Exit code: 0 when nothing is left (a dry run always 0), 1 when anything failed or needs a manual login.
export function authExitCode(result) {
  if (result.dryRun) return 0;
  return result.failed.length || result.unsupported.length ? 1 : 0;
}

// `apm-flow mcp auth`: print the plan before any login (they are interactive), run it, print the outcome and set the exit code.
export function authCommand(inventoryOptions, { expiredOnly = false, dryRun = false } = {}, print = () => {}) {
  const plan = planAuth(inventoryMcpServers(inventoryOptions), { expiredOnly });
  print(formatAuthPlan(plan, { dryRun }));
  const outcome = runAuth(plan, { dryRun });
  print(formatAuthResult(outcome));
  process.exitCode = authExitCode(outcome);
}
