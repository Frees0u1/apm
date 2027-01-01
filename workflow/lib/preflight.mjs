// Preflight (spec: workflow/spec/permissions.md): the checks the engine and
// `apm-flow doctor` run before work starts, cached in the state directory (preflight.json) so the engine can ask on
// every start-up without paying for them each time.
//   preflight.identity  who agents write to GitHub as (doctor's identity checks, one line)
//   paseo.version       the Paseo CLI is at least paseo-plugin.json requirements.paseo
//   hooks.paths         every hook command in the providers' settings names a file that exists (a stale plugin path)
//   policies            every role's policy compiles for every participating provider
//   engine              engine.json is fresh (a crashed engine is not restarted by Paseo)
// Each check is { id, ok, level, detail, fix } as doctor.mjs makes them.
import fs from "node:fs";
import { ignore } from "../../shared/ignore.mjs";
import { skillsDriftTexts } from "../../shared/skills-drift.mjs";
import { firstLine } from "../../shared/helpers.mjs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atLeast, check, identityChecks, parseVersion } from "./doctor.mjs";
import { engineAlerts, engineStale, readHealth } from "./engine/tick.mjs";
import { quiesced } from "./engine/quiesce.mjs";
import { COMPILED_PROVIDERS, policyProblems } from "./policy.mjs";
import { allParticipatingProviders, settingsFiles } from "./providers.mjs";
import { capabilityGaps, providerFor, SETTINGS_PROVIDERS, sessionMcpHttpDrop, sessionMcpSupport } from "./providers/index.mjs";
import { describeOrphan, findOrphans, mergeKeptOrphans, snapshotProblem } from "./orphans.mjs";
import { readJson, writeJson } from "./state.mjs";
import { compat, stampStatus } from "./devversion.mjs";
import { assertStateMigrated, assertStateVersion, INCOMPATIBLE_STATE_VERSION, stateVersionWarning } from "./engine/state/version.mjs";
import { COMMIT, CONTRACT, PACKAGE_ROOT, VERSION } from "./skills.mjs";

export const PREFLIGHT = "preflight.json";
export const PREFLIGHT_MAX_AGE_MS = 10 * 60_000;
const PLUGIN_MANIFEST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "paseo-plugin.json");

// ">=0.19.1" -> [0, 19, 1]; null without a floor.
export function paseoRequirement(manifestText = fs.readFileSync(PLUGIN_MANIFEST, "utf8")) {
  const req = JSON.parse(manifestText).requirements?.paseo;
  const m = /^>=\s*(\d+)\.(\d+)\.(\d+)/.exec(req || "");
  return m ? m.slice(1, 4).map(Number) : null;
}

export function paseoVersionCheck(run, want = paseoRequirement()) {
  const r = run("paseo", ["--version"]);
  if (!r.ok) return check("paseo.version", false, "paseo is not callable", "install Paseo (the engine runs inside its daemon) and put its CLI on PATH", "warn");
  const have = parseVersion(r.out);
  const ok = !want || atLeast(have, want);
  return check("paseo.version", ok, `paseo ${have.join(".")}${want ? ` (needs ${want.join(".")} or newer)` : ""}`, `update Paseo to ${want?.join(".")} or newer`);
}

// The settings files whose hooks run commands: Claude Code and CodeBuddy Code, user and repository scope.
export function hookSettingsFiles(root, home = process.env.HOME || os.homedir()) {
  return SETTINGS_PROVIDERS.flatMap((p) => settingsFiles(p, root, home));
}

// The files a hook command names: absolute or ~ paths, and relative paths of a script (.mjs, .js, .sh ...).
export function commandPaths(command, home = process.env.HOME || os.homedir()) {
  const words = String(command).match(/"[^"]*"|'[^']*'|\S+/g) || [];
  return words
    .map((w) => w.replace(/^["']|["']$/g, ""))
    .filter((w) => !w.includes("$") && (w.startsWith("/") || w.startsWith("~/") || /^[\w.-]+\/.*\.(mjs|cjs|js|ts|sh|py)$/.test(w)))
    .map((w) => (w.startsWith("~/") ? path.join(home, w.slice(2)) : w));
}

// Hook commands whose files are missing: [{ file, event, path }]. read(file) -> text | null.
export function staleHooks(files, read, exists, root) {
  const out = [];
  for (const file of files) {
    let settings;
    try {
      settings = JSON.parse(read(file) ?? "null");
    } catch {
      continue; // an unreadable settings file is the provider's problem, reported by the provider
    }
    for (const [event, groups] of Object.entries(settings?.hooks || {}))
      for (const g of Array.isArray(groups) ? groups : [])
        for (const h of g?.hooks || [])
          for (const p of commandPaths(h?.command || "")) if (!exists(path.isAbsolute(p) ? p : path.join(root, p))) out.push({ file, event, path: p });
  }
  return out;
}

export function hooksCheck(stale) {
  if (!stale.length) return check("hooks.paths", true, "every hook command names a file that exists");
  const list = stale.map((s) => `${s.event} hook in ${s.file} runs ${s.path}, which does not exist`);
  return check("hooks.paths", false, list.join("; "), `edit or remove those hooks; for APM's own supervisor guard run apm-flow hooks install --provider claude (it rewrites the path)`);
}

// Compiled against a sample worktree of each backend (Paseo's and the local one), so a deny rule that covers where
// worktrees really live fails here, not only one that covers the repository root.
export function policiesCheck(config, root, home = process.env.HOME || os.homedir()) {
  const participating = allParticipatingProviders(config);
  const providers = participating.filter((p) => COMPILED_PROVIDERS.includes(p));
  const brokerOnly = participating.filter((p) => !COMPILED_PROVIDERS.includes(p));
  const samples = [path.join(home, ".paseo", "worktrees", "x", "agent-issue-0"), path.resolve(root, config.worktreeDir || ".worktrees", "issue-0")];
  const problems = [
    ...new Set(
      samples.flatMap((worktree) =>
        policyProblems(config, providers, { repo: root, worktree, state: root, skills: root, gitdir: "", gitcommon: path.join(root, ".git"), test: config.commands?.test || "", setup: config.commands?.setup || "", home }),
      ),
    ),
  ];
  return check("policies", !problems.length, problems.length ? problems.join("; ") : `every role compiles for ${providers.join(", ") || "no provider"}${brokerOnly.length ? `; no compiler, broker-only: ${brokerOnly.join(", ")}` : ""}`, "fix permissions.policies in your local profile (apm-flow profile set; workflow/spec/permissions.md)");
}

// provider.capabilities: each participating provider's capabilities the registry does not list as supported (a provider
// with no compiler is broker-only), so a provider's gap is named, not skipped (providers/index.mjs).
export function providerCapabilitiesCheck(config) {
  const providers = allParticipatingProviders(config);
  const gaps = providers.flatMap((p) => {
    const g = Object.entries(capabilityGaps(p));
    if (providerFor(p) === null) return [`${p}: not a built-in provider; the broker alone enforces its rules`];
    return g.length ? [`${p}: ${g.map(([k, v]) => `${k} ${v}`).join(", ")}${providerFor(p).capabilities.rules === "supported" ? "" : " (no compiled profile)"}`] : [];
  });
  return check("provider.capabilities", !gaps.length, gaps.length ? gaps.join("; ") : `${providers.join(", ") || "no provider"}: no capability gaps`, "the broker alone enforces each gap named (workflow/spec/permissions.md, Providers); browser escalate: the run asks to run a browser command outside the sandbox, and the broker decides; nothing to fix unless you need provider-side rules there", "warn");
}

// mcp.sessionServers: a warning for each participating provider where Paseo is not known to apply `mcpServers`, with the
// enabled server names of mcp.servers. null without an enabled server, so a machine without the key sees no line.
export function mcpSessionServersCheck(config) {
  const servers = config?.mcp?.servers;
  const enabled = servers && typeof servers === "object" ? Object.entries(servers).filter(([, e]) => e && typeof e === "object" && e.enabled !== false) : [];
  const names = enabled.map(([n]) => n);
  if (!names.length) return null;
  const httpNames = enabled.filter(([, e]) => e.type === "http" || e.type === "sse").map(([n]) => n);
  const providers = allParticipatingProviders(config);
  const lines = providers.flatMap((p) => {
    const v = sessionMcpSupport(p);
    const out = v === "supported" ? [] : [`${p}: sessionMcp ${v}; servers not applied: ${names.join(", ")}`];
    if (httpNames.length && sessionMcpHttpDrop(p) === "may-drop") out.push(`${p}: Paseo can drop the http servers ${httpNames.join(", ")} when the agent does not accept http`);
    return out;
  });
  return check("mcp.sessionServers", !lines.length, lines.length ? lines.join("; ") : `${providers.join(", ") || "no provider"}: Paseo applies mcp.servers (${names.join(", ")})`, "unsupported: the engine passes no servers to that provider and the start goes on (run.mcp event). unknown: the engine passes them, and a refusal from Paseo is retried once without them. A dropped http server leaves no signal (workflow/spec/mcp.md, Machine servers)", "warn");
}

export const GITHUB_RATE_LIMIT_WARN = 500;

export function githubRateLimitCheck(dir, now = Date.now(), threshold = GITHUB_RATE_LIMIT_WARN) {
  const h = readHealth(dir);
  const backoff = h?.rateLimitBackoff;
  if (backoff?.until && Date.parse(backoff.until) > now) {
    return check("github.quota", false, `rate limited until ${backoff.until}`, "wait for the GitHub GraphQL window to reset, or switch identity to app (apm-flow identity guide)", "warn");
  }
  const rl = h?.rateLimit;
  if (!rl || typeof rl.remaining !== "number") return null;
  const who = rl.identity ? ` (${rl.identity})` : "";
  const reset = rl.resetAt ? `, resets ${rl.resetAt}` : "";
  if (rl.remaining < threshold) {
    return check("github.quota", false, `GraphQL budget low: ${rl.remaining}/${rl.limit}${who}${reset}`, "reduce polling or wait for the GitHub GraphQL window to reset", "warn");
  }
  return check("github.quota", true, `${rl.remaining}/${rl.limit} GraphQL${who}${reset}`);
}

export function engineCheck(dir, now = Date.now()) {
  const h = readHealth(dir);
  if (!h) return check("engine", false, "the engine has not ticked in this repository yet", "start Paseo with the APM plugin enabled (paseo plugin ls), or run apm-flow engine tick once", "warn");
  if (!engineStale(h, now)) {
    const slow = engineAlerts(h, now).find((a) => a.kind === "slow-tick");
    if (slow) return check("engine", false, `${slow.text}; last tick ${h.lastTick} on ${h.host}`, "set engine.slowTickSeconds to raise the limit, or look for the cause: GitHub latency, a large snapshot", "warn");
    return check("engine", true, `last tick ${h.lastTick} on ${h.host}`);
  }
  const q = quiesced(dir, now);
  if (q) return check("engine", false, `${hotUpdateNote(q)}; last tick ${h.lastTick} on ${h.host}`, "wait for the hot update to finish", "warn");
  return check("engine", false, `engine.json is stale: last tick ${h.lastTick} on ${h.host}${h.error ? ` (${h.error})` : ""}; Paseo does not restart a crashed plugin`, "paseo plugin reload apm", "error", "paseo plugin reload apm");
}

export const hotUpdateNote = (q) => `hot update in progress (engine quiesced until ${q.until}${q.reason ? `: ${q.reason}` : ""})`;

// `quiet`: the active quiesce marker, if any. During a hot update the new CLI runs next to the old engine for a while:
// that is a warning, not an error, so a handover can go on. A running engine of another build but the same kit
// contract works with this CLI: a warning too. commit, contract and root: this CLI's, known for its own version only.
// health.root names the copy the engine ticked with: this CLI's package means the next tick catches up by itself;
// another one is the plugin's bundled copy, a global install of another npm prefix, or this CLI is a checkout.
export function engineVersionCheck(health, currentVersion = VERSION, quiet = null, { commit = currentVersion === VERSION ? COMMIT : null, contract = currentVersion === VERSION ? CONTRACT : null, root = currentVersion === VERSION ? PACKAGE_ROOT : null } = {}) {
  const current = { version: currentVersion, commit, contract };
  const entries = Array.isArray(health?.skillsDrift) ? health.skillsDrift.filter(Boolean) : [];
  // Skills of an older build of the same major version still work (blocking: false); a string entry cannot be judged.
  const drift = skillsDriftTexts(entries.filter((d) => typeof d === "string" || d.blocking !== false));
  const olderDrift = skillsDriftTexts(entries.filter((d) => typeof d !== "string" && d.blocking === false));
  const relation = health?.cliVersion ? compat({ version: health.cliVersion, commit: health.commit, contract: health.contract }, current) : "same";
  // A running engine of an older build of the same major version works with this CLI: a warning that names the fix. A
  // newer engine, another major version or a version that does not parse is blocked, also with a matching kit contract.
  const status = health?.cliVersion ? stampStatus({ version: health.cliVersion, commit: health.commit, contract: health.contract }, current) : "ok";
  const engineOlder = status === "older";
  const elsewhere = Boolean(health?.root && root && health.root !== root);
  const builds = `running engine is ${health?.cliVersion}${health?.commit ? ` at ${health.commit}` : ""}${elsewhere ? ` from ${health.root}` : ""}, on-disk CLI is ${currentVersion}`;
  const align = elsewhere
    ? `the engine ticks with another apm-flow than this one (${health.root}); the engine host takes the global install of the npm on the Paseo daemon's PATH when it speaks the board's protocol, else the plugin's bundled copy (paseo plugin logs apm shows the choice): install the same build there, or update the plugin (paseo plugin update apm --yes)`
    : "the next engine tick runs this CLI; if this stays, paseo plugin reload apm";
  const blocked = status === "blocked";
  if (blocked || drift.length) {
    const parts = [
      ...(blocked ? [builds] : []),
      ...(drift.length ? [`skills drift: ${drift.join("; ")}`] : []),
    ];
    if (quiet) return check("engine.version", false, `${hotUpdateNote(quiet)}; ${parts.join("; ")}`, "wait for the hot update to finish", "warn");
    if (!blocked) return check("engine.version", false, parts.join("; "), "apm-flow skills update for each provider named above", "error");
    return check("engine.version", false, parts.join("; "), align, "error", elsewhere ? null : "paseo plugin reload apm");
  }
  if (engineOlder) return check("engine.version", false, `${quiet ? `${hotUpdateNote(quiet)}; ` : ""}${builds}; an older build of the same major version, so runs go on${olderDrift.length ? `; older skills: ${olderDrift.join("; ")}` : ""}`, align, "warn", elsewhere ? null : "paseo plugin reload apm");
  if (olderDrift.length) return check("engine.version", false, `older skills still work, so runs go on: ${olderDrift.join("; ")}`, "apm-flow skills update for each provider named above", "warn");
  if (relation === "build") return check("engine.version", false, `${builds}; same kit contract ${current.contract}, so runs go on`, align, "warn");
  if (!health?.cliVersion) return check("engine.version", true, health ? "engine.json predates cliVersion" : "no engine.json yet");
  return check("engine.version", true, `engine CLI ${health.cliVersion} matches on-disk ${currentVersion}`);
}

const MIGRATE_FIX = "apm-flow pause, then apm-flow migrate and apm-flow migrate --apply";

// The state gate, as a check. An older state directory with no live record that needs a rewrite is read as it is: a
// warning that names apm-flow migrate. A newer one, or an older one with such a record, stops the engine: an error with the
// gate's reason and fix.
export function stateVersionCheck(dir) {
  try {
    assertStateVersion(dir);
    assertStateMigrated(dir);
  } catch (e) {
    const fix = e.code === INCOMPATIBLE_STATE_VERSION ? "install or update apm-flow to a version that supports this state, then restart the engine" : MIGRATE_FIX;
    return check("state.version", false, firstLine(e), fix, "error");
  }
  const warning = stateVersionWarning(dir);
  if (!warning) return check("state.version", true, "state layout is current or new");
  return check("state.version", false, warning, MIGRATE_FIX, "warn");
}

// The same warning from the last tick (`stateWarning` in engine.json), for the board panel: no scan of the state directory.
export function stateWarningCheck(health) {
  return health?.stateWarning ? check("state.version", false, health.stateWarning, MIGRATE_FIX, "warn") : null;
}

// What APM made on this machine that no open issue, running run or live request claims (orphans.mjs). Without an engine
// snapshot nothing is known about open issues, so the check passes.
export function orphansCheck(config, dir, run, opts = {}) {
  let found;
  try {
    found = findOrphans({ config, dir, run, ...opts });
  } catch (e) {
    return check("orphans", false, `could not look for orphans: ${firstLine(e)}`, "apm-flow cleanup --orphans after fixing the error", "warn");
  }
  if (!found) return check("orphans", true, `not checked: ${snapshotProblem(dir, opts.now)}`);
  const { orphans, notApm, kept, unavailable } = found;
  const note = [notApm.length ? `${notApm.length} not APM's, left alone` : null, unavailable.length ? `${unavailable.join(", ")} could not be listed` : null].filter(Boolean).join("; ");
  if (!orphans.length && !kept.length) return check("orphans", true, `nothing APM made is unclaimed${note ? ` (${note})` : ""}`);
  const { orphans: merged, unmatchedKept } = mergeKeptOrphans(orphans, kept);
  const lines = [...merged.map(describeOrphan), ...unmatchedKept.map((l) => `#${l.issue}: ${l.what} (${l.why})`)];
  const detail = `${lines.slice(0, 5).join("; ")}${lines.length > 5 ? `; and ${lines.length - 5} more` : ""}${note ? ` (${note})` : ""}`;
  const hasUnkept = merged.some((o) => !o.keptWhy);
  return check(
    "orphans",
    false,
    detail,
    hasUnkept
      ? "apm-flow cleanup --orphans removes them and keeps anything with uncommitted or unpushed work; review a kept one by hand"
      : "review each kept item by hand (it has uncommitted or unpushed work that cleanup preserves)",
    "warn",
    hasUnkept ? "apm-flow cleanup --orphans" : null,
  );
}

// The checks, run now. probe: doctor's probe ({ run, exists, read?, which, ... }).
export function preflightChecks({ config, root = config.root, dir, probe, now = Date.now(), home } = {}) {
  const read = probe.read || ((f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null));
  const ident = identityChecks(config, probe, { offline: true, root });
  const bad = ident.filter((r) => !r.ok && r.level === "error");
  const rlCheck = githubRateLimitCheck(dir, now);
  return [
    check("preflight.identity", !bad.length, bad.length ? bad.map((r) => r.detail).join("; ") : `identity ${config.identity}`, bad[0]?.fix ?? null, "error", bad[0]?.command ?? null),
    paseoVersionCheck(probe.run),
    hooksCheck(staleHooks(hookSettingsFiles(root, home), read, probe.exists, root)),
    policiesCheck(config, root, home),
    engineCheck(dir, now),
    engineVersionCheck(readHealth(dir), VERSION, quiesced(dir, now)),
    stateVersionCheck(dir),
    orphansCheck(config, dir, probe.run, { now }),
    ...(rlCheck ? [rlCheck] : []),
  ];
}

// The cached preflight: preflight.json when younger than maxAgeMs (and not forced), else a fresh run that is written
// back. Returns { at, cached, results }.
export function preflight(opts) {
  const { dir, now = Date.now(), maxAgeMs = PREFLIGHT_MAX_AGE_MS, force = false } = opts;
  const file = path.join(dir, PREFLIGHT);
  const old = readJson(file, null);
  if (!force && old?.at && now - Date.parse(old.at) < maxAgeMs && Array.isArray(old.results)) return { ...old, cached: true };
  const results = preflightChecks({ ...opts, now });
  const out = { at: new Date(now).toISOString(), results };
  try {
    fs.mkdirSync(dir, { recursive: true });
    writeJson(file, out);
  } catch (e) {
    ignore("a read-only state directory only loses the cache", e);
  }
  return { ...out, cached: false };
}
