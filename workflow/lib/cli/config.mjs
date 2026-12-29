// The configuration and run-policy commands: config, permissions, profile, override, pause/resume, defer/undefer,
// rules, runtime, quota and model. bin/cli.mjs dispatches here from its COMMAND_TABLE and passes the handler context
// (the parsed command line, fail, usage, emit, kit, timing, withBackend, print and the other shared helpers).
import { loadChecked } from "../kit-intact.mjs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

// Every module loads through `need`: a failed load exits 75 with the install marker, and the kit is checked after each
// load, before the command acts (workflow/spec/engine.md, Kit guard).
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../${name}.mjs`);

export async function config(cli) {
  const { cmd, sub, flag } = cli;
  const [{ v2ctx, loadRepoConfig, loadConfig }, v2, { default: YAML }] = await Promise.all([cli.kit(), lib("config/commands"), need("yaml")]);
  if (["get", "explain", "check", "schema"].includes(sub)) {
    const { store, primary, root } = v2ctx();
    const json = flag("--json");
    if (sub === "schema") return cli.emit(cmd, () => v2.configSchema());
    if (sub === "check") return cli.emit(cmd, () => v2.configCheck(store, { json, primary, load: () => loadConfig(root) }));
    return cli.emit(cmd, () => (sub === "get" ? v2.configGet : v2.configExplain)(store, cli.arg(2), { json, primary }));
  }
  if (sub && !sub.startsWith("-")) cli.fail(await cli.usage(cmd));
  const view = flag("--view");
  if (view || flag("--sources")) {
    const { store, primary, root } = v2ctx();
    const loaded = () => {
      try {
        return loadConfig(root);
      } catch {
        return undefined; // the view reports the broken config itself; it only loses the permission lists
      }
    };
    return cli.emit(cmd, () => (view ? v2.configView(store, { primary, config: loaded() }) : v2.configSources(store, { json: flag("--json"), primary })));
  }
  const repoConfig = loadRepoConfig();
  const { root, files, ...effective } = repoConfig;
  const rel = (f) => (f ? path.relative(root, f) || f : "none");
  if (flag("--json")) return cli.print(JSON.stringify({ files, profile: repoConfig.v2.profile, revision: repoConfig.v2.revision, sources: { "report.timeZone": { layer: repoConfig.v2.timeZoneSource } }, warnings: repoConfig.v2.warnings, config: effective }, null, 2));
  for (const w of repoConfig.v2.warnings) cli.errPrint(`warning: ${w}`);
  const { store } = v2ctx();
  const selection = store.selection();
  const header = [`# example:  ${rel(files.example)}`];
  if (files.settings) header.push(`# settings: ${files.settings}`);
  header.push(`# profile:  ${repoConfig.v2.profile.name} (${files.profile}), selected by ${v2.selectedByText(selection)}, revision ${repoConfig.v2.revision}`);
  header.push(`# report.timeZone: ${repoConfig.v2.timeZoneSource}`);
  return cli.print(`${header.join("\n")}\n${YAML.stringify(effective)}`);
}

// The compiled policy of one role, or every role, for a provider (default: the dispatch provider).
function permissionsPolicy(cli, { repoRoot, loadConfig, policy, agy, parseTarget }) {
  const root = repoRoot();
  const repoConfig = loadConfig(root);
  const provider = parseTarget(cli.option("--provider", repoConfig.dispatch.provider)).provider;
  const cwd = path.resolve(cli.option("--cwd", root));
  const vars = { ...agy.placeholderValues(repoConfig, cwd, cli.env) };
  const role = cli.positional(2)[0];
  if (role && !policy.POLICY_ROLES.includes(role)) cli.fail(`role is one of ${policy.POLICY_ROLES.join(", ")}`);
  const out = (role ? [role] : policy.POLICY_ROLES).map((r) => policy.compile(repoConfig, r, provider, vars));
  if (cli.flag("--json")) return cli.print(JSON.stringify(role ? out[0] : out, null, 2));
  for (const c of out) {
    cli.print(`${c.role}: policy ${c.policy} (${c.caps.join(", ")}) on ${provider}, mode ${c.mode}${c.problems.length ? `\n  problems: ${c.problems.join("; ")}` : ""}`);
    if (role) cli.print(c.args ? `  args: ${c.args.join(" ")}${c.rules ? `\n  rules (execpolicy, written to the worktree's .codex/rules/apm.rules):\n${c.rules.replace(/^(?=.)/gm, "    ")}` : ""}` : JSON.stringify(c.settings, null, 2));
  }
  return out.some((c) => c.problems.length) ? 1 : 0;
}

// What the broker does with the requests it saw before (design 7.5).
// --since is an ISO time or a duration (7d, 12h). With --match the command previews a candidate entry instead.
async function permissionsReplay(cli, { config: repoConfig, store, dir, permExplain }) {
  const since = cli.option("--since", null);
  const from = /^\d+[dh]$/.test(since ?? "") ? (await lib("stats")).parseSince(since) : since;
  const match = cli.option("--match", null);
  if (match !== null) {
    const candidate = { role: cli.option("--role", "*"), match, decision: cli.option("--decision", "allow"), scope: cli.option("--scope", "local") };
    let r;
    try {
      r = permExplain.replayCandidate({ config: repoConfig, dir, since: from, candidate });
    } catch (e) {
      return cli.fail(e.message);
    }
    return cli.print(cli.flag("--json") ? JSON.stringify(r, null, 2) : `${candidate.decision} ${candidate.role}: ${match} [${candidate.scope}] matches ${r.matched} of ${r.total} requests${since ? ` since ${since}` : ""}${r.unjudged ? `; ${r.unjudged} not judged, worktree unknown or gone` : ""}${r.skipped ? `; ${r.skipped} could not be rebuilt` : ""}`);
  }
  const r = permExplain.replay({ config: repoConfig, grants: store.localPermissions(), dir, since: from });
  if (cli.flag("--json")) return cli.print(JSON.stringify({ ...r, allowed: [...r.allowed], denied: [...r.denied], granted: [...r.granted], entries: [...r.entries], unjudged: [...r.unjudged] }, null, 2));
  return cli.print(permExplain.formatReplay(r, { profile: store.selection().name ?? "default", since }));
}

// What the broker does with a request (design 7.5).
function permissionsExplain(cli, k, m) {
  const { repoRoot, loadConfig, configStore, primaryRoot, stateDir } = k;
  const { policy, permExplain, parseTarget, supervisorChoice } = m;
  const root = repoRoot();
  const repoConfig = loadConfig(root);
  const store = configStore(root);
  const dir = stateDir(primaryRoot(root));
  if (cli.sub === "replay") return permissionsReplay(cli, { config: repoConfig, store, dir, permExplain });
  if (cli.sub === "match") {
    const result = permExplain.permissionMatch(dir, {
      role: cli.option("--role"), pattern: cli.option("--pattern"), decision: cli.option("--decision", "allow"),
      run: cli.option("--run"), request: cli.option("--request"),
    });
    return cli.print(cli.flag("--json") ? JSON.stringify(result) : `${result.count} requests in 7d${result.coversRequest === null ? "" : `, covers request: ${result.coversRequest}`}`);
  }
  const [tool, rawInput, providerOpt, cwdOpt, asJson] = [cli.option("--tool", null), cli.option("--input", "{}"), cli.option("--provider", null), cli.option("--cwd", root), cli.flag("--json")]; // options first: positional would take `--tool <name>` for the command
  const [role, command] = cli.positional(2);
  if (!role || !policy.POLICY_ROLES.includes(role) || (command == null) === (tool == null)) cli.fail(`permissions explain <role> '<command>' | <role> --tool <name> [--input <json>] [--provider <name>] [--cwd <dir>] [--json]  (roles: ${policy.POLICY_ROLES.join(", ")})`);
  let input = {};
  try {
    input = JSON.parse(rawInput);
  } catch {
    cli.fail("--input must be JSON");
  }
  const roleProvider = () => (role === "supervisor" ? repoConfig.supervisor?.provider || supervisorChoice(repoConfig).provider : repoConfig.dispatch.provider);
  const e = permExplain.explain({ config: repoConfig, grants: store.localPermissions(), role, provider: parseTarget(providerOpt ?? roleProvider()).provider, command, tool, input, cwd: path.resolve(cwdOpt), state: dir });
  return cli.print(asJson ? JSON.stringify(e, null, 2) : permExplain.formatExplain(e));
}

// The effective rule list of one role, or of each role, in the order the broker checks it.
async function permissionsRules(cli, k, policy) {
  const { repoRoot, loadConfig, configStore } = k;
  const ruleList = await lib("rule-list");
  const root = repoRoot();
  const config = loadConfig(root);
  const store = configStore(root);
  const [role] = cli.positional(2);
  if (role !== undefined && !policy.POLICY_ROLES.includes(role)) cli.fail(`permissions rules [<role>] [--json]  (unknown role "${role}"; roles: ${policy.POLICY_ROLES.join(", ")})`);
  const shared = { config, layers: ruleList.ruleLayers(store), grants: store.localPermissions(), unattended: store.runtime({ kind: "unattended-allow" }), files: { grants: store.permissionsFile, runtime: store.runtimeFile } };
  const lists = (role ? [role] : policy.POLICY_ROLES).map((r) => ruleList.effectiveRules({ ...shared, role: r }));
  return cli.print(cli.flag("--json") ? JSON.stringify(role ? lists[0] : lists, null, 2) : ruleList.formatRules(lists));
}

function permissionsGrants(cli, { v2ctx, byLogin }, v2) {
  const { cmd, sub, option } = cli;
  const { store, root } = v2ctx();
  // The migration warning is for this command only: `config --view --json` (a board poll) reads grantsList without it.
  if (sub === "ls" || sub === "list") return cli.emit(cmd, () => ({ ...v2.grantsList(store, { json: cli.flag("--json") }), warn: v2.legacyWarning(store) }));
  const by = byLogin(root);
  if (sub === "revoke") return cli.emit(cmd, () => v2.grantRevoke(store, cli.arg(2), { by }));
  return cli.emit(cmd, () => v2.grantAdd(store, { role: option("--role"), pattern: option("--pattern"), reason: option("--reason"), provider: option("--provider"), by, for: option("--for"), until: option("--until") }));
}

// permissions entry add|list|edit|remove (rm): the entries of every source, written to the file each comes from.
function permissionsEntries(cli, { v2ctx, byLogin }, v2) {
  const { cmd, option } = cli;
  const action = cli.arg(2) === "rm" ? "remove" : cli.arg(2);
  if (!v2.ENTRY_ACTIONS.includes(action)) cli.fail(`permissions entry add|list|edit|remove (rm)  (unknown action "${action ?? ""}")`);
  const { store, root } = v2ctx();
  const json = cli.flag("--json");
  if (action === "list") return cli.emit(cmd, () => v2.entryList(store, { all: cli.flag("--all"), json }));
  const by = byLogin(root);
  if (action === "remove") return cli.emit(cmd, () => v2.entryRemove(store, cli.arg(3), { by, json }));
  if (action === "edit") {
    return cli.emit(cmd, () => v2.entryEdit(store, cli.arg(3), { role: option("--role"), scope: option("--scope"), match: option("--match"), decision: option("--decision"), for: option("--for"), until: option("--until"), noUntil: cli.flag("--no-until"), reason: option("--reason"), noReason: cli.flag("--no-reason"), by, json }));
  }
  return cli.emit(cmd, () => v2.entryAdd(store, { role: option("--role"), match: option("--match"), decision: option("--decision"), scope: option("--scope", "local"), reason: option("--reason"), provider: option("--provider"), by, for: option("--for"), until: option("--until"), json }));
}

// The provider's own permission file: init writes it, path prints it, run launches the provider with it.
async function permissionsNative(cli, { repoRoot }, perms) {
  const { cmd, sub } = cli;
  const example = sub === "init" && cli.flag("--example");
  const args = sub === "init" ? cli.positional(2) : cli.rest;
  const [provider, separator, ...nativeArgs] = args;
  if (sub === "run" && perms.permissionRunHint(provider)) cli.fail(perms.permissionRunHint(provider));
  if (!perms.PERMISSION_PROVIDERS.includes(provider) || !["init", "path", "run"].includes(sub) ||
      (sub === "run" ? separator !== "--" || !nativeArgs.length : args.length !== 1)) cli.fail(await cli.usage(cmd));
  const root = repoRoot(sub === "run" ? perms.permissionRunCwd(provider, nativeArgs) : undefined);
  if (sub === "init") return cli.print(perms.initPermissions(root, provider, { example }));
  if (sub === "path") return cli.print(perms.permissionLocation(root, provider).file);
  const command = [provider, ...nativeArgs];
  const profile = perms.supportsLocalPermissions(command, provider) ? perms.readPermissions(root, provider) : null;
  const [exe, ...launchArgs] = perms.applyLocalPermissions(command, provider, profile);
  const result = spawnSync(exe, launchArgs, { stdio: "inherit", env: cli.env, cwd: cli.cwd });
  if (result.error) throw result.error;
  return result.status ?? (128 + (os.constants.signals[result.signal] ?? 0));
}

export async function permissions(cli) {
  const { sub } = cli;
  const [k, v2, policy, agy, permExplain, { parseTarget }, { supervisorChoice }, perms] = await Promise.all([cli.kit(), lib("config/commands"), lib("policy"), lib("agysettings"), lib("explain"), lib("providers"), lib("engine/supervisor-agent"), lib("permissions")]);
  if (sub === "policy") return permissionsPolicy(cli, { repoRoot: k.repoRoot, loadConfig: k.loadConfig, policy, agy, parseTarget });
  if (sub === "rules") return permissionsRules(cli, k, policy);
  if (sub === "explain" || sub === "replay" || sub === "match") return permissionsExplain(cli, k, { policy, permExplain, parseTarget, supervisorChoice });
  if (sub === "entry") return permissionsEntries(cli, k, v2);
  if (["ls", "list", "grant", "revoke"].includes(sub)) return permissionsGrants(cli, k, v2);
  return permissionsNative(cli, k, perms);
}

export async function profile(cli) {
  const { flag, option } = cli;
  if (cli.options("--repo").length > 1) throw new Error("Use --repo once.");
  const [{ v2ctx, byLogin }, v2, { pinnedTo }] = await Promise.all([cli.kit(), lib("config/commands"), lib("engine/control")]);
  const { store, primary, root } = v2ctx();
  const opts = { json: flag("--json"), force: flag("--force"), from: option("--from"), changes: option("--changes"), drain: flag("--drain"), yes: flag("--yes"), by: byLogin(root), primary, repo: option("--repo"), clear: flag("--clear"), pinned: (dropped, target) => pinnedTo(target.stateDir, dropped) };
  return cli.emit(cli.cmd, () => v2.profileCommand(store, cli.sub, cli.positional(2), opts));
}

export async function settings(cli) {
  const [{ v2ctx, byLogin }, v2] = await Promise.all([cli.kit(), lib("config/commands")]);
  const { store, root } = v2ctx();
  const opts = { json: cli.flag("--json"), repo: cli.option("--repo"), changes: cli.option("--changes"), by: byLogin(root) };
  return cli.emit(cli.cmd, () => v2.settingsCommand(store, cli.sub, cli.positional(2), opts));
}

export async function override(cli) {
  const { cmd, sub } = cli;
  const [{ v2ctx, byLogin }, v2] = await Promise.all([cli.kit(), lib("config/commands")]);
  const { store, root } = v2ctx();
  const json = cli.flag("--json");
  const opts = { ...cli.timing(), reason: cli.option("--reason"), by: byLogin(root) };
  if (sub === "ls" || sub === "list") return cli.emit(cmd, () => v2.runtimeList(store, { json, kind: "override" }));
  if (sub === "rm") return cli.emit(cmd, () => v2.runtimeRemove(store, cli.arg(2), { kind: "override", by: opts.by }));
  const [key, value] = sub === "add" ? cli.positional(2) : cli.positional(1);
  return cli.emit(cmd, () => v2.overrideAdd(store, key, value, opts));
}

// A pause or resume of the runtime layer: a usage error prints the usage, any other error exits 1.
async function runtimeCall(cli, call) {
  try {
    return call();
  } catch (e) {
    if (e.usage) cli.fail(`apm-flow ${cli.cmd}: ${e.message}\n${await cli.usage(cli.cmd)}`);
    cli.errPrint(e.message);
    return cli.exit(1);
  }
}

const runsWord = (n) => (n === 1 ? "run" : "runs");
const runTarget = (j) => (j.pr ? `PR #${j.pr}` : `#${j.issue}`);

async function refreshBeforeResume(cli, { k, m }, { root, provider }) {
  let config;
  try {
    config = k.ctx().config;
  } catch (e) {
    cli.errPrint(`warning: usage not refreshed (${m.firstLine(e)}); resuming with the cached usage`);
    return true;
  }
  const dir = k.stateDir(root);
  let connectErr = null;
  const result = await cli.withBackend({
    optional: true,
    cliUsage: true,
    onOptionalError: (e) => { connectErr = e; },
  }, async (backend) => {
    if (!backend) return { refreshed: false, reason: connectErr ? m.firstLine(connectErr) : "Paseo daemon unreachable" };
    return m.refreshProviderUsage({ config, dir, backend, provider });
  });
  if (!result.refreshed) {
    cli.errPrint(`warning: usage not refreshed (${result.reason}); resuming with the cached usage`);
    return true;
  }
  if (result.over.length) {
    for (const item of result.over) cli.errPrint(`kept pause for ${item.target}: ${item.detail}`);
    return false;
  }
  return true;
}

async function resume(cli, { k, v2, m }, { store, root, primary, provider, by }) {
  const { flag } = cli;
  const all = flag("--all");
  const restartStopped = flag("--restart-stopped");
  const dropStopped = flag("--drop-stopped");
  const dropRaw = cli.option("--drop", "");
  if (restartStopped && dropStopped) cli.fail("--restart-stopped and --drop-stopped cannot both be set");
  if (provider && (restartStopped || dropStopped || dropRaw)) cli.fail("--restart-stopped, --drop-stopped and --drop cannot be combined with --provider");
  if (provider && !(await refreshBeforeResume(cli, { k, m }, { root, provider }))) return cli.exit(1);
  const drop = dropRaw ? dropRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const matches = (e) => e.kind === "pause" && (all || (e.provider || null) === (provider || null));
  const stopped = store.runtime({ kind: "pause" }).filter((e) => !e.provider && matches(e)).flatMap((e) => (Array.isArray(e.stopped) ? e.stopped : []));
  const requeued = stopped.length ? m.requeueStoppedRuns(k.stateDir(root), stopped, { by, drop: dropStopped ? stopped.map((s) => s.run) : drop }) : null;
  const res = await runtimeCall(cli, () => v2.resume(store, { provider, all, by, refresh: () => m.refreshRepoBase(primary || root) }));
  if (!requeued) return cli.print(res.out);
  const { queued, dropped } = requeued;
  const parts = [res.out];
  if (queued.length) parts.push(`requeued ${queued.length} stopped ${runsWord(queued.length)} as continuation: ${queued.map((j) => `${j.role} ${runTarget(j)} (from ${j.cause})`).join(", ")}`);
  if (dropped.length) parts.push(`dropped ${dropped.length} stopped ${runsWord(dropped.length)}`);
  cli.print(parts.join("\n"));
}

// A pause must work when the repository config cannot load (a rename not rolled out yet): only the quota check
// needs the config, so without it the pause is recorded unarmed, with a warning.
function quotaTargetsOf(cli, { k, m }, { dir, store, firstLine }) {
  const quotaTargets = [];
  try {
    quotaTargets.push(...m.overQuotaTargets(k.ctx().config, m.readUsage(dir)), ...m.heldQuotaTargets(dir, store));
  } catch (e) {
    cli.errPrint(`warning: quota auto-resume not armed: ${firstLine(e)}`);
  }
  return quotaTargets;
}

// pause --now stops the live runs too: through the backend factory, or on the next tick without a connection.
async function stopLiveRuns(cli, { k, m }, { dir, store, res }) {
  const { withBackend } = cli;
  const live = m.listRuns(dir).filter((r) => m.ACTIVE_STATES.includes(r.state));
  const hasLivePaseo = live.some((r) => r.backend?.kind === "paseo" && r.backend.agentId);
  await withBackend({
    enabled: hasLivePaseo,
    optional: true,
    onOptionalError: (e) => k.ignore("no Paseo daemon reachable: the pause is recorded without touching live agents", e),
  }, async (backend) => {
    const { stopped, deferred } = await m.stopRunsForHardOff(
      { dir, now: () => Date.now() },
      res.entry,
      { backendFor: (r) => (r.backend?.kind === "paseo" ? backend : null), store, deferUnreachablePaseo: true },
    );
    const lines = [res.out];
    if (stopped.length) lines.push(`stopped ${stopped.length} live ${runsWord(stopped.length)}: ${stopped.map((s) => `${s.run} (${s.role} ${runTarget(s)})`).join(", ")}`);
    if (deferred.length) lines.push(`${deferred.length} live Paseo ${runsWord(deferred.length)} will be stopped on the next engine tick (Paseo daemon unreachable from CLI)`);
    cli.print(lines.join("\n"));
  });
}

async function pause(cli, { k, v2, m }, { store, root, provider, by }) {
  const { flag } = cli;
  const now = flag("--now");
  const noNew = flag("--no-new");
  const autoResumeOnQuota = !flag("--no-auto-resume");
  const dir = k.stateDir(root);
  const quotaTargets = autoResumeOnQuota ? quotaTargetsOf(cli, { k, m }, { dir, store, firstLine: m.firstLine }) : [];
  const scopedTargets = provider ? quotaTargets.filter((t) => t === provider || t.startsWith(`${provider}:`)) : quotaTargets;
  const res = await runtimeCall(cli, () => v2.pause(store, { provider, ...cli.timing(), reason: cli.option("--reason"), by, now, noNew, autoResumeOnQuota, quotaTargets: scopedTargets, quotaArmed: scopedTargets.length > 0 }));
  if (!now) return cli.print(res.out);
  return stopLiveRuns(cli, { k, m }, { dir, store, res });
}

export async function pauseResume(cli) {
  const [k, v2, { refreshRepoBase }, { requeueStoppedRuns, stopRunsForHardOff }, { ACTIVE_STATES, listRuns }, { overQuotaTargets, heldQuotaTargets, readUsage, refreshProviderUsage }, { firstLine }] = await Promise.all([cli.kit(), lib("config/commands"), lib("config/repo-base"), lib("engine/control"), lib("engine/runs"), lib("engine/quota"), need("../../../shared/helpers.mjs")]);
  const m = { refreshRepoBase, requeueStoppedRuns, stopRunsForHardOff, ACTIVE_STATES, listRuns, overQuotaTargets, heldQuotaTargets, readUsage, refreshProviderUsage, firstLine };
  const { store, root, primary } = k.v2ctx();
  if (cli.sub && !cli.sub.startsWith("-")) cli.fail(await cli.usage(cli.cmd));
  const scope = { store, root, primary, provider: cli.option("--provider"), by: k.byLogin(root) };
  return (cli.cmd === "resume" ? resume : pause)(cli, { k, v2, m }, scope);
}

export async function defer(cli) {
  const [{ v2ctx, byLogin }, v2] = await Promise.all([cli.kit(), lib("config/commands")]);
  const { store, root } = v2ctx();
  const opts = { ...cli.timing(), reason: cli.option("--reason"), by: byLogin(root) };
  return cli.emit(cli.cmd, () => (cli.cmd === "defer" ? v2.defer(store, cli.arg(1), opts) : v2.undefer(store, cli.arg(1), opts)));
}

export async function rules(cli) {
  const { cmd, sub } = cli;
  const [{ v2ctx, byLogin }, v2] = await Promise.all([cli.kit(), lib("config/commands")]);
  const { store, root } = v2ctx();
  const json = cli.flag("--json");
  const opts = { ...cli.timing(), scope: cli.option("--scope"), reason: cli.option("--reason"), by: byLogin(root) };
  if (sub === "ls" || sub === "list") return cli.emit(cmd, () => v2.runtimeList(store, { json, kind: "rule" }));
  if (sub === "rm" || sub === "done") return cli.emit(cmd, () => v2.runtimeRemove(store, cli.arg(2), { kind: "rule", by: opts.by }));
  if (sub === "add") return cli.emit(cmd, () => v2.ruleAdd(store, cli.positional(2).join(" "), opts));
  return cli.fail(await cli.usage(cmd));
}

export async function runtime(cli) {
  const { cmd, sub, option } = cli;
  const [{ v2ctx, byLogin }, v2] = await Promise.all([cli.kit(), lib("config/commands")]);
  const { store, root } = v2ctx();
  if (sub === "prune") return cli.emit(cmd, () => ({ out: `${store.pruneRuntime().length} expired entr(ies) and ${store.pruneGrants().length} expired grant(s) dropped` }));
  if (sub === "rm") return cli.emit(cmd, () => v2.runtimeRemove(store, cli.arg(2), { by: byLogin(root) }));
  if (sub === "allow") return cli.emit(cmd, () => v2.unattendedAllow(store, { ...cli.timing(), run: option("--run"), role: option("--role"), reason: option("--reason"), by: byLogin(root) }));
  if (sub === "extend") return cli.emit(cmd, () => v2.runtimeExtend(store, cli.arg(2),{ ...cli.timing(), by: byLogin(root) }));
  if (sub && sub !== "ls" && sub !== "list" && !sub.startsWith("-")) cli.fail(await cli.usage(cmd));
  const json = cli.flag("--json");
  const all = cli.flag("--all");
  return cli.emit(cmd, () => v2.runtimeList(store, { json, all }));
}

const percent = (cli, raw, name) => {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0 || n > 100) cli.fail(`${name} must be a number from 1 to 100`);
  return n;
};

// The quota settings in the maintainer's active local profile.
function quotaUpdates(cli, repoConfig, resolveProvider) {
  const prov = cli.option("--provider", null);
  const enabledRaw = cli.option("--enabled", null);
  const pauseRaw = cli.option("--pause", null);
  const backlogRaw = cli.option("--backlog", null);
  if (enabledRaw === null && pauseRaw === null && backlogRaw === null) {
    cli.fail("quota set [--enabled true|false] [--pause <1-100>] [--backlog <1-100>] [--provider <name>]");
  }
  if (prov) {
    try {
      resolveProvider(repoConfig, prov);
    } catch (e) {
      cli.fail(e.message);
    }
  }
  const updates = {};
  if (enabledRaw !== null) {
    if (!["true", "false"].includes(enabledRaw)) cli.fail("--enabled must be true or false");
    updates[prov ? `quota.providers.${prov}.enabled` : "quota.enabled"] = enabledRaw === "true";
  }
  if (pauseRaw !== null) updates[prov ? `quota.providers.${prov}.pausePercent` : "quota.pausePercent"] = percent(cli, pauseRaw, "--pause");
  if (backlogRaw !== null) {
    if (prov) cli.fail("--backlog applies to dispatch.backlog.quotaPercent globally; omit --provider");
    updates["dispatch.backlog.quotaPercent"] = percent(cli, backlogRaw, "--backlog");
  }
  return { updates, prov };
}

// In the old layout both kinds of key go to the active profile. In the new layout quota.* goes to settings.yml and the
// backlog share (home: a profile) to the profile that settings.yml selects for this repository.
function quotaSet(cli, { loadConfig, configStore, setSettings, setSelectedProfile }, { repoConfig, resolveProvider, json }) {
  const { updates, prov } = quotaUpdates(cli, repoConfig, resolveProvider);
  const { root } = repoConfig;
  const backlogKey = "dispatch.backlog.quotaPercent";
  const legacy = configStore(root).layout() === "legacy";
  const files = [];
  if (legacy) files.push(setSettings(root, updates).file);
  else {
    const { [backlogKey]: backlog, ...quotaKeys } = updates;
    // The profile write fails more often (no selection, no file), so it goes first and a refusal leaves settings.yml alone.
    if (backlog !== undefined) files.push(setSelectedProfile(root, { [backlogKey]: backlog }).file);
    if (Object.keys(quotaKeys).length) files.unshift(setSettings(root, quotaKeys).file);
  }
  const next = loadConfig(root);
  const out = { quota: next.quota, backlogQuotaPercent: next.dispatch.backlog.quotaPercent };
  const where = legacy ? `your local profile ${next.v2.profile.name}` : files.join(" and ");
  return cli.print(json ? JSON.stringify(out, null, 2) : `updated ${where}: quota.enabled=${next.quota.enabled}, pausePercent=${next.quota.pausePercent}%, backlog=${next.dispatch.backlog.quotaPercent}%${prov ? `, provider ${prov}=${JSON.stringify(next.quota.providers?.[prov] ?? {})}` : ""}`);
}

export async function quota(cli) {
  const { cmd, sub } = cli;
  const [k, { resolveProvider, roleProviders }, { formatQuota, readUsage }, { recoveryProviderStatus }] = await Promise.all([cli.kit(), lib("providers"), lib("engine/quota"), lib("engine/recovery")]);
  const { config: repoConfig } = k.ctx();
  const json = cli.flag("--json");
  if (sub === "set") return quotaSet(cli, k, { repoConfig, resolveProvider, json });
  if (sub === "restored") {
    const provider = cli.arg(2);
    if (!provider || cli.positional(2).length !== 1) return cli.fail(await cli.usage(cmd));
    resolveProvider(repoConfig, provider);
    const { restoreProviderQuota } = await lib("engine/control");
    const dir = k.stateDir(k.primaryRoot(repoConfig.root));
    const by = cli.option("--by") || k.byLogin(repoConfig.root);
    const result = await cli.withBackend({ optional: true, cliUsage: true }, (backend) =>
      restoreProviderQuota({ dir, config: repoConfig, store: k.configStore(repoConfig.root), now: Date.now, backends: { paseo: backend } }, provider, { by, backend }));
    return cli.print(json ? JSON.stringify(result, null, 2) : `${provider}: provider restart ${result.restart}. Restarted runs: ${result.restarted.join(", ") || "none"}. Skipped: ${result.skipped.join(", ") || "none"}.`);
  }
  if (sub && !sub.startsWith("-")) cli.fail(await cli.usage(cmd));
  // Read only: the engine caches Paseo's usage report and writes or clears quota pauses every tick.
  const dir = k.stateDir(k.primaryRoot(repoConfig.root));
  const usageReport = readUsage(dir);
  const status = recoveryProviderStatus({ config: repoConfig, dir });
  const pauses = {};
  for (const e of k.configStore(repoConfig.root).runtime({ kind: "pause" })) if (e.provider) pauses[e.provider] ??= `${e.reason || "no reason"}${typeof e.until === "string" ? ` until ${e.until}` : ""}, by ${e.by}`;
  if (json) return cli.print(JSON.stringify({ usage: usageReport, pauses, providers: Object.fromEntries(Object.keys(repoConfig.quota.providers || {}).concat(roleProviders(repoConfig, "implementer")).map((t) => [t, status(t)])) }, null, 2));
  cli.print(usageReport ? `Paseo usage read ${usageReport.at}` : "no Paseo usage report yet: the engine writes it on every tick (open the APM board in Paseo)");
  return cli.print(formatQuota(repoConfig, usageReport, pauses, Date.now(), status).join("\n"));
}

// The model table of one provider: every tier, size, role and effort.
function modelSummary(cli, { p, name, repoConfig }, m) {
  const rows = m.formatModelSummary(p, name, repoConfig);
  if (!cli.flag("--json")) return cli.print(rows.join("\n"));
  return cli.print(
    JSON.stringify(
      {
        provider: p.target || name,
        pool: p.pool || null,
        permissionMode: repoConfig.dispatch.permissionMode,
        tiers: p.tiers,
        models: p.models,
        roles: Object.fromEntries(m.MODEL_ROLES.map((r) => [r, m.modelListForRole(p, r)])),
        efforts: p.efforts || {},
        roleProviders: Object.fromEntries(m.DISPATCH_ROLES.map((r) => [r, m.roleProviders(repoConfig, r)])),
      },
      null,
      2,
    ),
  );
}

// The model for an issue, by its labels.
function issueModel(cli, { ctx, p, repoConfig, effortOver }, m, what) {
  const { gh } = ctx();
  let issue;
  try {
    issue = gh.json("api", `repos/{owner}/{repo}/issues/${what}`);
  } catch {
    cli.errPrint(`issue #${what} not found, or GitHub could not be read (gh auth status)`);
    cli.exit(1);
  }
  if (issue?.pull_request) cli.fail(`#${what} is a pull request; give its issue's number`);
  const choice = m.modelChoice(issue || {}, p, repoConfig.labels, effortOver);
  return { models: choice.models, model: choice.model, effort: choice.effort, size: { sizeFrom: choice.sizeFrom, label: choice.label, entry: choice.entry, note: m.describeSize(choice) } };
}

// The model to start an agent with: by an issue's labels (an implementer, including revise runs), or by role
// (verifier, reviewer, planner, setup). Printed as a model id; "" means the provider's or agent's own default.
export async function model(cli) {
  const [{ loadRepoConfig, ctx }, { lightModels, formatModelSummary }, { roleProviders, resolveProvider }, { describeSize, DISPATCH_ROLES, EFFORT_LEVELS, effortForRole, MODEL_ROLES, modelChoice, modelListForRole }] = await Promise.all([cli.kit(), lib("engine/models"), lib("providers"), lib("protocol")]);
  const m = { formatModelSummary, roleProviders, describeSize, DISPATCH_ROLES, MODEL_ROLES, modelChoice, modelListForRole };
  if (cli.flag("--light")) return cli.print(JSON.stringify({ lights: lightModels() }, null, 2));
  const repoConfig = loadRepoConfig();
  const json = cli.flag("--json");
  const effortOver = cli.option("--effort", "");
  if (effortOver && !EFFORT_LEVELS.includes(effortOver)) cli.fail(`--effort must be one of: ${EFFORT_LEVELS.join(", ")}`);
  const provOpt = cli.option("--provider", null);
  const argsLeft = cli.positional(1);
  const what = argsLeft[0] || "";
  const usage = `model [<issue> | ${MODEL_ROLES.join(" | ")}] [--provider <name>] [--effort <level>] [--json]`;
  const isIssue = /^\d+$/.test(what);
  if (argsLeft.length > 1 || (what && !isIssue && !MODEL_ROLES.includes(what))) cli.fail(usage);
  const roleHint = MODEL_ROLES.includes(what) ? what : "implementer";
  const name = provOpt || roleProviders(repoConfig, roleHint)[0];
  let p;
  try {
    p = resolveProvider(repoConfig, name);
  } catch (e) {
    cli.fail(e.message);
  }
  if (!what) return modelSummary(cli, { p, name, repoConfig }, m);
  let picked;
  if (isIssue) picked = issueModel(cli, { ctx, p, repoConfig, effortOver }, m, what);
  else {
    const models = modelListForRole(p, what);
    picked = { models, model: models[0] || "", effort: effortForRole(p, what, effortOver), size: null };
  }
  const { model: chosen, models, effort, size } = picked;
  if (json) return cli.print(JSON.stringify({ provider: p.target || name, pool: p.pool || null, for: what, model: chosen, models, effort, permissionMode: repoConfig.dispatch.permissionMode, ...(size || {}) }));
  return cli.print(chosen || "(default)");
}
