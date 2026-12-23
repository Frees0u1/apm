#!/usr/bin/env node
// apm-flow: the APM workflow kit's CLI. `apm-flow help` lists the commands.
import { assertKitIntact, loadChecked } from "../workflow/lib/kit-intact.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { COMMANDS } from "../workflow/lib/manifest.mjs";

// Every other module loads on demand, so a command pays only for what it runs. `need` is the one door: a failed load
// exits 75 with the install marker, and the kit is checked after each load, before the command acts. The handler
// modules under workflow/lib/cli/ load through here too, and each has its own `need` for what it loads.
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../workflow/lib/${name}.mjs`);
const { firstLine } = await need("../shared/helpers.mjs");
const usage = async (cmd) => (await lib("help")).usage(cmd);
// The config, repository, GitHub and state helpers most commands share, loaded once. ctx, v2ctx and byLogin stay
// synchronous: the callbacks other modules call take them.
let kitLoad;
const kit = () => (kitLoad ??= lib("cli-kit").then((m) => m.loadKit({ option, fail })));
const argv = process.argv.slice(2);
// argv is parsed once, at the start of main; these are read-only views over that result and never change argv.
// Flags and options count only before `--`; everything after it is positional.
let parsed;
// Positional arguments from index `from` (0 is the command, 1 the sub-command), without the `--` separator.
const positional = (from) => parsed.positional.slice(from);
const arg = (n) => parsed.positional[n];
const flag = (name) => parsed.flags.has(name);
// The first value of an option; a repeated option keeps its first value.
const option = (name, fallback) => parsed.values.get(name)?.[0] ?? fallback;
// Every value of a repeatable option (`--scan a --scan b`).
const options = (name) => parsed.values.get(name) ?? [];
// A usage error: thrown, so every `finally` (a Paseo connection's close) runs; bin/apm-flow.mjs prints it and exits 2.
const fail = (msg) => {
  throw Object.assign(new Error(msg), { exitCode: 2 });
};

// --help/-h prints the command's usage and exits 0; an unknown flag exits 2. Both before anything runs.
async function checkArgs(cmd, args) {
  const { FLAGS } = await lib("cli-flags");
  const allowed = FLAGS[`${cmd} ${args[0]}`] || FLAGS[cmd] || {};
  const bad = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") break;
    if (a === "--help" || a === "-h") {
      console.log(await usage(cmd));
      process.exit(0);
    }
    if (!/^--[a-z]|^-[a-zA-Z]$/.test(a)) continue; // "- rule" or "-5" is a value, not a flag
    if (!(a in allowed)) bad.push(a);
    else if (allowed[a]) {
      // An option's value never looks like a flag: `--title --dry-run` must not eat --dry-run (it once filed for real).
      const v = args[i + 1];
      if (v === undefined || v === "--" || /^--[a-z]|^-[a-zA-Z]$/.test(v)) fail(`apm-flow ${cmd}: ${a} needs a value${v === undefined || v === "--" ? "" : `, not the flag ${v}`}\n${await usage(cmd)}`);
      i++;
    }
  }
  if (bad.length) fail(`apm-flow ${cmd}: unknown flag ${bad.join(", ")} (put \`--\` before a value that starts with -)\n${await usage(cmd)}`);
}

// The engine's own Paseo connection, or the command ends with why there is none.
const paseoOrFail = async () => (await lib("engine/backends/paseo")).connectEngine().then((p) => (assertKitIntact(), p), (e) => fail(e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${firstLine(e?.message || e)}`));
async function emit(cmd, run) {
  let r;
  try {
    r = run();
  } catch (e) {
    if (e.usage) fail(`apm-flow ${cmd}: ${e.message}\n${await usage(cmd)}`);
    console.error(e.message);
    process.exit(1);
  }
  if (r.json !== undefined) console.log(JSON.stringify(r.json, null, 2));
  else if (r.out) console.log(r.out);
  if (r.exit) process.exit(r.exit);
}
const timing = () => ({ for: option("--for"), until: option("--until"), untilLabel: option("--until-label") });
const readStdin = () => fs.readFileSync(0, "utf8");
const paseoBackendOf = (paseoBackend, paseo) => paseoBackend(paseo.api, { client: paseo.client, log: (m) => console.error(m) });

// What every handler gets: the parsed command line with its read views, and the shared helpers. One instance of each:
// a handler module never builds its own kit or parse. Handler modules print through print and errPrint, because
// library code does not call console.log.
const handlerContext = () => ({ cmd: parsed.cmd, sub: parsed.sub, rest: parsed.rest, parsed, flag, option, options, positional, arg, fail, usage, emit, kit, timing, readStdin, paseoOrFail, print: console.log, errPrint: console.error });

async function helpCommand() {
  return console.log((await lib("help")).HELP);
}

async function versionCommand() {
  return console.log((await lib("skills")).VERSION);
}

async function reposCommand() {
  const repos = await lib("repos");
  const json = flag("--json");
  const scanDirs = options("--scan");
  const argsLeft = positional(1);
  const action = argsLeft[0] || "list";
  if (action !== "list" || argsLeft.length > 1) fail("repos [list] [--json] [--scan <dir>]...");
  const result = repos.discoverRepos({ scanDirs });
  return console.log(json ? JSON.stringify(result, null, 2) : repos.formatRepos(result));
}

async function mcpCommand() {
  const [mcp, mcpAuth] = await Promise.all([lib("mcp"), lib("mcp-auth")]);
  const json = flag("--json");
  const providers = options("--provider");
  const repo = option("--repo", null);
  const scanDirs = options("--scan");
  const noProbe = flag("--no-probe");
  const dryRun = flag("--dry-run");
  const expiredOnly = flag("--expired-only");
  const argsLeft = positional(1);
  const action = argsLeft[0] || "list";
  const inventory = { providers: providers.length ? providers : undefined, repo, scanDirs, probe: !noProbe };
  if (action === "auth" && argsLeft.length === 1) return mcpAuth.authCommand(inventory, { expiredOnly, dryRun }, console.log);
  if (action !== "list" || argsLeft.length > 1) {
    fail("mcp list [--json] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe]\n       mcp auth [--expired-only] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--dry-run]");
  }
  const result = mcp.inventoryMcpServers(inventory);
  return console.log(json ? JSON.stringify(result, null, 2) : mcp.formatMcpInventory(result));
}

async function migrateCommand({ cmd }) {
  const [{ v2ctx, byLogin, stateDir }, v2] = await Promise.all([kit(), lib("config/commands")]);
  const { store, root, primary } = v2ctx();
  const apply = flag("--apply");
  const force = flag("--force");
  const json = flag("--json");
  const name = option("--name", "default");
  const by = byLogin(root);
  return emit(cmd, () => v2.migrate(store, { apply, force, json, name, by, explicit: force || name !== "default", primary, stateDir: stateDir(primary || root), all: flag("--all") }));
}

async function doctorCommand() {
  const [{ repoRoot, repos, ignore }, { failures, formatDoctor, runDoctor }, skills] = await Promise.all([kit(), lib("doctor"), lib("skills")]);
  try {
    repos.tryRegisterRepo(repoRoot());
  } catch (e) {
    ignore("not inside a repository: doctor runs without registering one", e);
  }
  const results = runDoctor({ offline: flag("--offline") });
  console.log(flag("--json") ? JSON.stringify({ ok: !failures(results).length, version: skills.VERSION, checks: results }, null, 2) : formatDoctor(results));
  return process.exit(failures(results).length ? 1 : 0);
}

async function cleanupCommand() {
  const [{ loadRepoConfig, primaryRoot, stateDir }, { defaultProbe }, { cleanupOrphans }] = await Promise.all([kit(), lib("doctor"), lib("orphans")]);
  if (!flag("--orphans")) fail(`apm-flow cleanup: say what to clean\n${await usage("cleanup")}`);
  const config = loadRepoConfig();
  const out = cleanupOrphans({ config, dir: stateDir(primaryRoot(config.root)), run: defaultProbe().run, force: flag("--force"), json: flag("--json") });
  console.log(out.text);
  return process.exit(out.code);
}

async function skillsCommand({ sub, rest }) {
  const [{ repoRoot, loadRepoConfig, ctx, primaryRoot, stateDir, CONFIG_PATH }, { skillsReport }, { listRuns: listEngineRuns }, { providerNames }, skills] = await Promise.all([kit(), lib("skill-check"), lib("engine/runs"), lib("providers"), lib("skills")]);
  if (sub === "check") return console.log(skillsReport({ ...ctx(), pr: rest[0], json: flag("--json"), runsOf: (config) => listEngineRuns(stateDir(primaryRoot(config.root))) }));
  const provider = option("--provider");
  const scope = option("--scope", "user");
  const force = flag("--force");
  if (!["user", "project"].includes(scope)) fail("--scope is user or project");
  let config, root;
  try {
    root = repoRoot();
    config = loadRepoConfig(root);
  } catch {
    // Installing at user scope works outside a configured repository.
    if (scope === "project") throw new Error(`Project scope needs ${CONFIG_PATH}; run apm-flow init first.`);
    config = { providers: {} };
    root = process.cwd();
  }
  if (!provider) fail(`--provider is required: ${providerNames(config).join(", ")}`);
  if (sub === "install" || sub === "update") return skills.install(config, provider, scope, root, { force }).forEach((e) => console.log(`installed ${e}`));
  if (sub === "uninstall") return skills.formatUninstall(skills.uninstallDetailed(config, provider, scope, root)).forEach((l) => console.log(l));
  if (sub === "list") return skills.installed(config, provider, scope, root).forEach((u) => console.log(skills.formatInstalled(u)));
  return fail("skills install|update|uninstall|list --provider <name> [--scope user|project] | skills check <pr> [--json]");
}

async function labelsCommand({ sub }) {
  const [{ ctx }, { labelsCheck, labelsSync }] = await Promise.all([kit(), lib("ops")]);
  const { config, gh } = ctx();
  if (sub === "sync") {
    const r = labelsSync(config, gh, { prune: flag("--prune"), dryRun: flag("--dry-run") });
    r.steps.forEach((s) => console.log(s));
    r.warnings.forEach((w) => console.log(`warning: ${w}`));
    return console.log(r.steps.length ? "" : "labels already in sync");
  }
  if (sub === "check") {
    const r = labelsCheck(config, gh);
    if (flag("--json")) console.log(JSON.stringify(r, null, 2));
    else [...r.problems, ...r.warnings.map((w) => `warning: ${w}`)].forEach((l) => console.log(l));
    return process.exit(r.problems.length ? 1 : 0);
  }
  return fail("labels sync|check");
}

async function supervisorCommand({ sub, rest }) {
  const [{ repoRoot, primaryRoot, stateDir, configStore, ctx }, { runSupervisorCli }, { preflight: runPreflight }, { defaultProbe }, { paseoBackend }] = await Promise.all([kit(), lib("supervisor-cli"), lib("preflight"), lib("doctor"), lib("engine/backends/paseo")]);
  const root = repoRoot();
  const dir = stateDir(primaryRoot(root));
  const code = await runSupervisorCli({ sub, rest, root, dir, paseoAgentId: process.env.PASEO_AGENT_ID || null, flag, option, fail, ctx, configStore, runPreflight, defaultProbe, print: console.log, errPrint: console.error, connectPaseo: paseoOrFail, paseoBackendOf: (paseo) => paseoBackendOf(paseoBackend, paseo) });
  if (typeof code === "number" && code) process.exitCode = code;
}

const MERGE_EXIT = { merged: 0, "not-ready": 3 };

// The engine's merge for one PR, by hand (workflow/spec/merge.md): the same gate (the maintainer approved the
// head, no Fail verdict on it, green checks) and the same merge and cleanup, with the bot identity.
async function mergeCommand({ sub }) {
  if (!/^\d+$/.test(sub || "")) fail("merge <pr> [--paseo] [--json]");
  const [{ ctx, primaryRoot, stateDir, configStore }, { cliEngine }, { botGh }, { describeMerge, mergeNow }, { paseoBackend, withBackend, withPaseo }] = await Promise.all([kit(), lib("engine/cli"), lib("engine/publisher"), lib("engine/merge"), lib("engine/backends/paseo")]);
  const { config, gh } = ctx();
  const dir = stateDir(primaryRoot(config.root));
  const r = await withPaseo(() => (flag("--paseo") ? paseoOrFail() : null), (paseo) => withBackend(paseo ? paseoBackendOf(paseoBackend, paseo) : null, async (backend) => {
    const engine = cliEngine(config, gh, dir, { store: configStore(config.root), refresh: false, backend });
    return mergeNow(engine, Number(sub), { gh: await botGh(config), read: gh });
  }));
  if (flag("--json")) console.log(JSON.stringify(r, null, 2));
  else console.log(describeMerge(r));
  return process.exit(Object.hasOwn(MERGE_EXIT, r.state) ? MERGE_EXIT[r.state] : 1);
}

async function startCommand({ sub, rest }) {
  const [{ ctx, primaryRoot, stateDir }, { EFFORT_LEVELS }, { roleProviders }, { describeJob, queueStart, START_ROLES, startJob }, { readSnapshot }] = await Promise.all([kit(), lib("protocol"), lib("providers"), lib("engine/launcher"), lib("engine/snapshot")]);
  const { config } = ctx();
  const dir = stateDir(primaryRoot(config.root));
  const num = (name) => {
    const v = option(name, null);
    if (v != null && !/^#?\d+$/.test(v)) fail(`${name} takes a number`);
    return v == null ? null : Number(v.replace("#", ""));
  };
  const effort = option("--effort", null);
  if (effort != null && !EFFORT_LEVELS.includes(effort)) fail(`--effort is one of ${EFFORT_LEVELS.join(", ")}`);
  const usageLine = `start <${START_ROLES.join("|")}> <n> [--issue <n>] [--pr <n>] [--phase <p>] [--provider <p>] [--model <m>] [--effort <level>] [--force] [--json]`;
  try {
    const fromAgent = Boolean(process.env.PASEO_AGENT_ID);
    // Read before the agent-session check.
    const provider = option("--provider", null), model = option("--model", null), force = flag("--force");
    if (fromAgent) {
      if (force) fail("--force is maintainer-only and cannot be used from an agent session");
      if (provider && !roleProviders(config, sub).includes(provider)) {
        fail(`provider "${provider}" is not allowed for role ${sub} in the active profile`);
      }
      if (model) fail("--model override is maintainer-only from an agent session");
    }
    const job = startJob({
      role: sub, target: rest[0] ?? null, issue: num("--issue"), pr: num("--pr"), phase: option("--phase", null),
      provider, model, effort, force,
      // An agent's start is the agent's own: its cause names the session, so it never lifts a stall.
      by: fromAgent ? `agent:${process.env.PASEO_AGENT_ID.slice(0, 8)}` : option("--by", os.userInfo().username),
      snapshot: readSnapshot(dir),
    });
    const queued = queueStart(dir, job);
    if (flag("--json")) return console.log(JSON.stringify(queued, null, 2));
    return console.log(queued.added
      ? `queued ${describeJob(job)}; the engine admits and starts it on its next tick (apm-flow engine status)`
      : `already queued: ${describeJob(job)}`);
  } catch (e) {
    if (e.code === "USAGE") fail(`${e.message}\n${usageLine}`);
    throw e;
  }
}

// The maintainer's instruction to the implementer bound to an issue (workflow/lib/engine/relay.mjs).
async function sayCommand({ sub }) {
  const [{ ctx, primaryRoot, stateDir, repoRoot }, { sayCommand: relaySay }, { filesState }, { botGh }, { readSnapshot }, sessionLock, ident] = await Promise.all([kit(), lib("engine/relay"), lib("engine/cli"), lib("engine/publisher"), lib("engine/snapshot"), lib("supervisor-session"), lib("identity")]);
  const { config } = ctx();
  const dir = stateDir(primaryRoot(config.root));
  const label = option("--by", null);
  const words = positional(2);
  if (!/^#?\d+$/.test(sub || "") || !words.length) fail("say <issue|pr> <text> [--by <label>]");
  const loginOf = () => ident.resolveGhLogin({ cwd: repoRoot() });
  const r = await relaySay(filesState(dir), { config, target: Number(sub.replace("#", "")), text: words.join(" "), label, claim: sessionLock.readSession(dir), snapshot: readSnapshot(dir), loginOf, botGh });
  if (!r.ok) fail(r.message);
  return console.log(r.message);
}

async function statusCommand() {
  const [{ ctx, stateDir, repoSlug, configStore }, { freshSnapshot, snapshotAge, snapshotGh }, { listRuns: listEngineRuns, ACTIVE_STATES }, { readQueue, readHealth, engineAlerts }, { queuedList, filesState, listWaits, attentionRuns, dispatchStatus, formatStatusSections, recentPromotions }, { formatSummary, needsUser, scan, summarize }, { readMergeQueue, queueView, formatMergeQueue }, { listBindings }, { readReview }, { pausedWork }, engineDecisions, { runtimeGates }] = await Promise.all([kit(), lib("engine/snapshot"), lib("engine/runs"), lib("engine/tick"), lib("engine/cli"), lib("status"), lib("engine/merge-queue"), lib("engine/implementers"), lib("engine/reviews"), lib("config/runtime"), lib("engine/decisions"), lib("engine/admit")]);
  const { config, gh: liveGh } = ctx();
  const fast = flag("--fast");
  const dir = stateDir(config.root);
  // The engine's snapshot while it is fresh (engine/snapshot.mjs): one GraphQL read instead of a scan per item.
  const snap = freshSnapshot(dir, { repo: repoSlug(config.root) });
  const gh = snap ? snapshotGh(liveGh, snap) : liveGh;
  const runs = listEngineRuns(dir);
  const rawQueued = readQueue(dir);
  const queued = queuedList(dir);
  const sum = summarize(scan(config, gh, { withUnanswered: !fast }), { queue: readMergeQueue(filesState(dir)), runs, queued: rawQueued, bindings: listBindings(filesState(dir)), reviews: (pr) => readReview(filesState(dir), pr) ?? null, paused: pausedWork(configStore(config.root)), decisions: engineDecisions.showDecisions(engineDecisions.openDecisions(dir), engineDecisions.configuredSupervisorMode(() => config, dir)), waits: listWaits(dir), supervisorMode: engineDecisions.configuredSupervisorMode(() => config, dir), engineAlerts: engineAlerts(readHealth(dir)) });
  // Runs come from the run registry only (engine/runs.mjs): live runs, and runs lost, failed or ended without a
  // report. Pauses and holds come from the runtime layer; decisions from the engine.
  const live = runs.filter((r) => ACTIVE_STATES.includes(r.state) || r.state === "suspended");
  const attention = attentionRuns(runs);
  const store = configStore(config.root);
  const gates = runtimeGates(store);
  const { off, dispatchLine } = dispatchStatus(store, gates, live);
  const pauses = [...(dispatchLine ? [dispatchLine] : []), ...Object.entries(gates.paused.providers).map(([p, why]) => `${p}: ${why}`)];
  const openDecisions = engineDecisions.showDecisions(engineDecisions.openDecisions(dir), sum.supervisorMode);
  const promotions = recentPromotions(dir);
  const { driftText, liveText, runsText, queuedText, pausedText, stoppedText, heldText, promotedText } = formatStatusSections({ dir, live, attention, queued, pauses, stoppedRuns: off.stopped || [], held: gates.held, promotions });
  const mergeQueue = queueView(filesState(dir));
  const snapText = snap ? `\nSnapshot     ${Math.round(snapshotAge(snap) / 1000)}s old (apm-flow engine tick refreshes it)` : "";
  // `decisions` in --json is the full open records on purpose, over the summary's short cards.
  console.log(flag("--json") ? JSON.stringify({ ...sum, runs: live, attention, queued, off, paused: gates.paused, held: gates.held, decisions: openDecisions, promotions, snapshot: snap ? { at: snap.at } : null, mergeQueue, needsUser: needsUser(sum) }, null, 2) : `${formatSummary(sum)}${snapText}${driftText}${liveText}${runsText}${queuedText}${pausedText}${stoppedText}${heldText}${mergeQueue ? `\n\n${formatMergeQueue(mergeQueue)}` : ""}${promotedText}`);
  return process.exit(needsUser(sum) ? 1 : 0);
}

async function poolCommand() {
  const [{ ctx, configStore, stateDir, primaryRoot }, { pool }, { runtimeGates }, { backlogBudget, readUsage }] = await Promise.all([kit(), lib("ops"), lib("engine/admit"), lib("engine/quota")]);
  const { config, gh } = ctx();
  const gates = runtimeGates(configStore(config.root));
  const { items, notes } = pool(config, gh, backlogBudget(config, readUsage(stateDir(primaryRoot(config.root))), Date.now(), { pausedProviders: gates.paused.providers }));
  return [...items, ...notes].forEach((l) => console.log(l));
}

async function promoteCommand({ sub }) {
  const [{ ctx }, { promote }, { resolveProvider }] = await Promise.all([kit(), lib("ops"), lib("providers")]);
  const { config, gh } = ctx();
  if (!/^\d+$/.test(sub || "")) fail("promote <issue> [--provider <name>]");
  const prefix = config.agentPrefix ? `${resolveProvider(config, option("--provider", config.dispatch.provider)).prefix} ` : "";
  const c = promote(config, gh, Number(sub), prefix);
  return console.log(`#${sub} Backlog -> Ready (${c.why})`);
}

// A runtime hold entry (workflow/spec/config.md): the engine's admission refuses work on that issue or PR.
async function holdCommand({ cmd, sub }) {
  const [{ v2ctx, byLogin }, v2] = await Promise.all([kit(), lib("config/commands")]);
  const { store, root } = v2ctx();
  if (sub === "ls" || sub === "list") return emit(cmd, () => v2.runtimeList(store, { json: flag("--json"), kind: "hold" }));
  const by = byLogin(root);
  if (sub === "release") return emit(cmd, () => v2.unhold(store, arg(2), { by }));
  return emit(cmd, () => v2.hold(store, sub, { ...timing(), reason: option("--reason"), by }));
}

async function workCommand({ cmd, sub }) {
  const [{ v2ctx, byLogin, ctx, stateDir, primaryRoot, repoRoot, configStore }, { handbackCli }, { workCommand: runWork }, { cliEngine }, { paseoBackend }, ident] = await Promise.all([kit(), lib("engine/handback-check"), lib("engine/work"), lib("engine/cli"), lib("engine/backends/paseo"), lib("identity")]);
  const { store, root } = v2ctx();
  return sub === "handback" ? process.exit(await handbackCli({ target: arg(2), flag, option, fail, ctx, dirOf: (config) => stateDir(primaryRoot(config.root)), env: process.env, login: () => ident.resolveGhLogin({ cwd: repoRoot() }), connectPaseo: paseoOrFail, print: console.log, errPrint: console.error, makeEngine: (paseo, config, gh, dir) => cliEngine(config, gh, dir, { store: configStore(config.root), refresh: false, backend: paseoBackendOf(paseoBackend, paseo) }) })) : emit(cmd, () => runWork(store, stateDir(primaryRoot(root)), { sub, issue: arg(2), by: byLogin(root), reason: option("--reason"), waitFor: option("--wait-for") }));
}

async function verdictCommand({ sub }) {
  const [{ ctx }, { describeVerdict, sweepVerdicts, syncVerdict }] = await Promise.all([kit(), lib("verdict")]);
  const { gh, config } = ctx();
  if (sub === undefined) {
    // Every open PR that carries a verdict label (what the dispatcher does at the start of each run).
    const all = sweepVerdicts(gh, config);
    for (const r of all) console.log(r.error ? `PR #${r.pr}: not synced: ${r.error}` : describeVerdict(r.pr, r.result ?? { verdict: null, label: null }));
    if (all.some((r) => r.error)) process.exitCode = 1;
    return all.length ? undefined : console.log("no open PR carries a verdict label");
  }
  if (!/^\d+$/.test(sub)) fail("verdict [<pr>]");
  const r = syncVerdict(gh, config, Number(sub));
  return console.log(r ? describeVerdict(Number(sub), r) : `PR #${sub}: skipped (not open, or no verdict labels listed in labels)`);
}

async function admitCommand() {
  const [{ ctx, stateDir, primaryRoot, configStore }, { admit, formatAdmit, gatherAdmitContext }, { RUN_ROLES }, { EFFORT_LEVELS }, { recoveryProviderStatus }, { skillsDrift }] = await Promise.all([kit(), lib("engine/admit"), lib("engine/runs"), lib("protocol"), lib("engine/recovery"), lib("doctor")]);
  const { config, gh } = ctx();
  const num = (name) => {
    const v = option(name, null);
    if (v != null && !/^\d+$/.test(v)) fail(`${name} takes a number`);
    return v == null ? null : Number(v);
  };
  const role = option("--role", null);
  if (!RUN_ROLES.includes(role)) fail(`admit --role <${RUN_ROLES.join("|")}> [--issue <n>] [--pr <n>] ...`);
  const effort = option("--effort", null);
  if (effort != null && !EFFORT_LEVELS.includes(effort)) fail(`--effort is one of ${EFFORT_LEVELS.join(", ")}`);
  flag("--dry-run"); // admit never starts anything; accepted so a dry run can be asked for explicitly
  const job = {
    role, issue: num("--issue"), pr: num("--pr"), phase: option("--phase", undefined), provider: option("--provider", null), model: option("--model", null),
    effort, force: flag("--force"), continuation: flag("--continue"),
  };
  const dir = stateDir(primaryRoot(config.root));
  // Quota from the engine's cached Paseo usage report, as the engine's own admission reads it.
  const d = admit(job, gatherAdmitContext(config, dir, { store: configStore(config.root), gh, job, providerStatus: recoveryProviderStatus({ config, dir }), skillsDrift: skillsDrift(config, config.root) }));
  console.log(flag("--json") ? JSON.stringify(d, null, 2) : formatAdmit(d));
  return process.exit(d.ok ? 0 : 3);
}

// decide list: the open decisions, or every decision with --all (and the event range with --all --range --json).
function listDecisions({ stateOf, formatDecisions, engineDecisions }, dir) {
  const all = flag("--all");
  if (!flag("--json")) return console.log(formatDecisions(dir, { all }));
  if (!all) return console.log(JSON.stringify(engineDecisions.openDecisions(dir), null, 2));
  return console.log(JSON.stringify(flag("--range") ? { range: stateOf(dir).range(), decisions: engineDecisions.allDecisions(dir) } : engineDecisions.allDecisions(dir), null, 2));
}

function recommendDecision({ engineDecisions, ctx }, { dir, by, fromAgent }) {
  const [id, choice] = positional(2);
  const why = option("--why", null);
  if (!id || !choice || !why) fail("decide recommend <id> <option> --why <text>");
  try {
    const d = engineDecisions.recommend(dir, id, choice, { why, by, supervisorMode: fromAgent ? engineDecisions.configuredSupervisorMode(() => ctx().config, dir) : "autopilot" });
    return console.log(`${d.id}: recommended ${d.recommendation.option}; ${d.maintainerOnly ? "the maintainer confirms it" : "answer it with apm-flow decide"}`);
  } catch (e) {
    if (["NO_DECISION", "ANSWERED", "BAD_OPTION", "NO_WHY", "SUPERVISOR_MODE"].includes(e.code)) fail(e.message);
    throw e;
  }
}

function answerDecision({ engineDecisions, ctx, ignore }, { dir, by, fromAgent }) {
  const note = option("--note", null);
  const [id, choice] = positional(1);
  if (!id || !choice) fail("decide <id> <option> [--note <text>] [--on <signal>[:<number>]] | decide recommend <id> <option> --why <text> | decide list [--all] [--json]");
  let maintainers = [];
  try {
    maintainers = ctx().config?.maintainers ?? [];
  } catch (e) {
    ignore("no readable config: no one is a maintainer, so maintainer-only answers are refused", e);
  }
  try {
    const d = engineDecisions.decide(dir, id, choice, { note, by, fromAgent, on: option("--on", null), supervisorMode: engineDecisions.configuredSupervisorMode(() => ctx().config, dir), maintainers });
    return console.log(`${d.id}: ${d.answer.option}${d.answer.on ? ` until ${d.answer.on.signal}${d.answer.on.target ? ` #${d.answer.on.target}` : ""}` : ""}${d.answer.note ? ` (${d.answer.note})` : ""}; the engine applies it on its next tick`);
  } catch (e) {
    if (["NO_DECISION", "ANSWERED", "BAD_OPTION", "MAINTAINER_ONLY", "NOTE_REQUIRED", "BAD_ON", "SUPERVISOR_MODE"].includes(e.code)) fail(e.message);
    throw e;
  }
}

async function decideCommand({ sub }) {
  const [{ ctx, stateDir, primaryRoot, repoRoot, ignore }, { stateOf, formatDecisions }, { showDecision }, engineDecisions, ident] = await Promise.all([kit(), lib("engine/cli"), lib("engine/reads"), lib("engine/decisions"), lib("identity")]);
  const dir = stateDir(primaryRoot(repoRoot()));
  if (sub === "list") return listDecisions({ stateOf, formatDecisions, engineDecisions }, dir);
  if (sub === "show") return emit("decide show", () => showDecision(dir, positional(2)[0], flag("--json")));
  const fromAgent = ident.hasAgentMarkers(process.env);
  // Who answered: an agent session (the supervisor), else the login gh is signed in as. --by is accepted for
  // old callers (the board) but never says who answered: only gh does.
  const role = process.env.APM_ROLE;
  if (fromAgent && role && role !== "supervisor") fail(`decisions are answered by the supervisor or a maintainer, not by a session with role ${role}`);
  const by = fromAgent ? `${role || process.env.PASEO_AGENT_ID ? "supervisor" : "agent"}:${(process.env.PASEO_AGENT_ID || "session").slice(0, 8)}` : ident.resolveGhLogin({ cwd: repoRoot() });
  if (sub === "recommend") return recommendDecision({ engineDecisions, ctx }, { dir, by, fromAgent });
  return answerDecision({ engineDecisions, ctx, ignore }, { dir, by, fromAgent });
}

// Screenshots to the pr-assets branch (design 7.3): apm-flow pr-assets push <pr> <file...> [--agent <name>]
async function prAssetsCommand({ sub }) {
  if (sub !== "push") fail("pr-assets push <pr> <file...> [--agent <name>]");
  const { pushPrAssets } = await lib("prassets");
  const [pr, ...files] = positional(2);
  try {
    const urls = pushPrAssets({ cwd: process.cwd(), pr: Number(pr), files, agent: option("--agent", process.env.APM_AGENT || "apm"), log: (m) => console.error(m) });
    return console.log(urls.join("\n"));
  } catch (e) {
    return fail(e.message);
  }
}

// The maintainer's own gh identity: hooks need admin rights (see workflow/lib/webhook.mjs).
async function webhookCommand({ cmd, sub }) {
  const [{ repoRoot }, webhook] = await Promise.all([lib("config"), lib("webhook")]);
  if (sub === "secret") return console.log(webhook.generateSecret());
  if (sub !== "setup" && sub !== "status") fail(await usage(cmd));
  const given = options("--repo");
  const wgh = webhook.makeWebhookGh(given.length ? process.cwd() : repoRoot());
  const repoList = given.length ? given : [wgh(["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"])];
  const url = option("--url", undefined);
  try {
    if (sub === "setup") {
      const secret = flag("--secret-stdin") ? fs.readFileSync(0, "utf8").trim() : process.env.APM_WEBHOOK_SECRET;
      for (const r of repoList) {
        for (const a of webhook.setupHook(wgh, r, { url, secret }).actions) console.log(`${r}: ${a.action} hook ${a.id} (secret written)`);
      }
      return;
    }
    const reports = repoList.map((r) => webhook.hookStatus(wgh, r, { url }));
    console.log(flag("--json") ? JSON.stringify(reports, null, 2) : webhook.formatStatus(reports));
    if (!webhook.statusOk(reports)) process.exit(1);
    return;
  } catch (e) {
    return fail(e.message);
  }
}

async function prLabelCommand({ sub, rest }) {
  const [{ ctx, stateDir, primaryRoot }, { prLabel }, ident, { listRuns: listEngineRuns }] = await Promise.all([kit(), lib("ops"), lib("identity"), lib("engine/runs")]);
  const { gh, config } = ctx();
  if (!/^\d+$/.test(sub || "") || !rest[0]) fail("pr-label <pr> <state|none>");
  return console.log(`PR #${sub}: ${prLabel(gh, Number(sub), rest[0], config, { worker: ident.blockedWorker(process.env, () => listEngineRuns(stateDir(primaryRoot(config.root)))) })}`);
}

async function issueStateCommand({ sub, rest }) {
  const [{ ctx, repoRoot, configStore, stateDir, primaryRoot }, { issueState }, { heldReason }, ident, { listRuns: listEngineRuns }] = await Promise.all([kit(), lib("ops"), lib("engine/work"), lib("identity"), lib("engine/runs")]);
  const { config, gh } = ctx();
  if (!/^\d+$/.test(sub || "") || !rest[0]) fail("issue-state <issue> <state>");
  return console.log(`#${sub}: ${issueState(gh, Number(sub), rest[0], { held: rest[0] === "Working" ? heldReason(configStore(repoRoot()), gh, config, Number(sub)) : null, worker: ident.blockedWorker(process.env, () => listEngineRuns(stateDir(primaryRoot(config.root)))) })}`); // a hold or pause refuses the claim
}

async function ciCommand({ sub }) {
  const [{ ctx }, ci] = await Promise.all([kit(), lib("ci")]);
  const timeout = Number(option("--timeout", "30"));
  const json = flag("--json");
  const head = option("--head", "");
  if (!/^\d+$/.test(sub || "") || !(timeout > 0) || (head && !/^[0-9a-f]{7,40}$/i.test(head))) fail("ci <pr> [--timeout <minutes>] [--head <sha>] [--json]");
  const { gh } = ctx();
  // In the PR branch's own checkout, the commit to gate is this HEAD, which may not be on GitHub yet.
  const git = (...a) => {
    try {
      return execFileSync("git", a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return "";
    }
  };
  const expect = head ? { sha: head.toLowerCase() } : { sha: git("rev-parse", "HEAD"), branch: git("symbolic-ref", "--short", "-q", "HEAD") };
  const v = await ci.waitCi(() => ci.fetchCi(gh, Number(sub), expect.branch === "" ? null : expect), { timeoutMs: timeout * 60_000 });
  console.log(json ? JSON.stringify(v, null, 2) : ci.formatCi(v));
  return process.exit(ci.ciExit(v.state));
}

async function auditCommand() {
  const [{ ctx, stateDir, primaryRoot }, { audit }] = await Promise.all([kit(), lib("ops")]);
  const { config, gh } = ctx();
  return audit(config, gh, { dryRun: flag("--dry-run"), fix: flag("--fix"), dir: stateDir(primaryRoot(config.root)) }).forEach((l) => console.log(l));
}

async function reportCommand({ cmd, sub }) {
  if (["parse", "template"].includes(sub)) {
    const [{ reportCommand: runReport }, envelope] = await Promise.all([lib("report-command"), lib("report")]);
    const { out, code } = await runReport(sub, { kit, envelope, option, flag, fail, readStdin });
    console.log(out);
    return process.exit(code);
  }
  if (sub && !sub.startsWith("-")) fail(await usage(cmd));
  const [{ ctx }, { report }] = await Promise.all([kit(), lib("notify")]);
  const { config, gh } = ctx();
  const msg = report(config, gh, { force: flag("--force"), dryRun: flag("--dry-run") });
  return msg && console.log(msg);
}

async function notifyCommand({ cmd, sub }) {
  if (!["emit", "log"].includes(sub)) fail(await usage(cmd));
  const [k, { notifyCommand: runNotify }] = await Promise.all([kit(), lib("notify-command")]);
  return runNotify(sub, k, { option, flag, fail, positional }).forEach((line) => console.log(line));
}

// corrections and artifacts: the PR body's Corrections table, and the verification artifacts its files need.
async function prCheckCommand({ cmd, sub }) {
  const [{ repoRoot, makeGh, repoCheckNames }, { readPrInputs }, artifacts, corrections] = await Promise.all([kit(), lib("prbody"), lib("artifacts"), lib("corrections")]);
  const root = repoRoot(), design = flag("--design");
  let problems;
  try {
    const { body, files, verification } = readPrInputs({ root, gh: makeGh(root), sub, bodyFile: option("--body-file", ""), base: option("--base", ""), usage: `${cmd} <pr> | ${cmd} --body-file <f> [--base <ref>]${cmd === "artifacts" ? " [--design]" : ""}`, withEntries: cmd === "artifacts" });
    problems = cmd === "artifacts" ? artifacts.missingArtifacts(verification, files, body, { design }) : corrections.checkCorrections(corrections.parseCorrections(body), files, repoCheckNames(root));
  } catch (e) {
    fail(e.message);
  }
  console.log(problems.length ? problems.join("\n") : "ok");
  process.exitCode = problems.length ? 1 : 0;
}

async function requestCommand({ sub }) {
  const [{ repoRoot, repoSlug, makeGh }, requestCli, skills] = await Promise.all([kit(), lib("request"), lib("skills")]);
  // --upstream files on the kit's repository and needs no local one: outside a repository gh runs in the current directory.
  const rootFor = (upstream) => {
    if (!upstream) return repoRoot();
    try {
      return repoRoot();
    } catch {
      return process.cwd();
    }
  };
  return requestCli.runRequestCli({ sub, rootFor, kit: { packageRoot: skills.PACKAGE_ROOT, version: skills.VERSION }, flag, option, options, positional, fail, makeGh, repoSlug, log: console.log });
}

async function reviewCommand({ sub }) {
  if (sub !== "plan") fail("review plan [--base <ref>] [--json]");
  const [{ loadRepoConfig, loadConfig, primaryRoot }, review, agy] = await Promise.all([kit(), lib("review"), lib("agysettings")]);
  const config = loadRepoConfig();
  const base = option("--base", review.defaultBase(config.root));
  // A headless agy reviewer gets the repository's read-only rules for this checkout, filled in from
  // the primary checkout's config, not the branch's.
  let slices;
  try {
    const primary = loadConfig(primaryRoot(config.root));
    slices = review.plan(config, review.changedFiles(config.root, base), { base, settingsFor: (p) => agy.settingsFor(primary, p, "reviewer", config.root) });
  } catch (e) {
    fail(e.message);
  }
  return console.log(flag("--json") ? JSON.stringify({ base, slices }, null, 2) : review.formatPlan(slices));
}

// For agy runs the supervisor starts itself (a verifier, a planner): pass the printed file with --settings.
async function agySettingsCommand() {
  const role = option("--role", "");
  if (!role) fail("agy-settings --role <role> [--cwd <dir>]");
  const [{ loadConfig, primaryRoot }, agy] = await Promise.all([lib("config"), lib("agysettings")]);
  const cwd = path.resolve(option("--cwd", process.cwd()));
  // The rules, the paths and the commands all come from the primary checkout of <dir>'s repository, never from a
  // PR branch's own config, which could widen what its verifier may read.
  try {
    return console.log(agy.writeRoleSettings(loadConfig(primaryRoot(cwd)), role, cwd));
  } catch (e) {
    return fail(e.message);
  }
}

async function stateCommand({ sub }) {
  const [{ repoRoot, primaryRoot, configStore }, { stateDir }, { exportState }] = await Promise.all([lib("config"), lib("state"), lib("engine/cli")]);
  return console.log(sub === "export" ? exportState(stateDir(primaryRoot(repoRoot())), configStore(repoRoot())) : stateDir(repoRoot()));
}

async function statsCommand() {
  const [{ loadRepoConfig, primaryRoot, stateDir, statePath, makeGh }, stats, { flowReport }, { listRuns: listEngineRuns }, { deliveryFrom, formatDelivery }, { formatQuality, qualityStats, readQualityInputs }, { formatAskStats }] = await Promise.all([kit(), lib("stats"), lib("flow-stats"), lib("engine/runs"), lib("delivery-stats"), lib("quality"), lib("engine/asktimeout")]);
  const config = loadRepoConfig();
  const by = option("--by", "role");
  if (!stats.GROUP_BY.includes(by)) fail(`apm-flow stats: --by is one of ${stats.GROUP_BY.join(", ")}`);
  let since;
  try { since = stats.parseSince(option("--since", "30d")); } catch (e) { fail(`apm-flow stats: ${e.message}`); }
  // --flow reads only the engine's run registry: turns per PR, handover to verifier, handovers no verifier ran on.
  if (flag("--flow")) return console.log(flowReport(listEngineRuns(stateDir(primaryRoot(config.root))), { since: since || 0, json: flag("--json") }));
  const runs = stats.collect(config, { root: primaryRoot(config.root), since });
  const rows = stats.group(runs, by);
  const { runRecords, merged, permissions, asks } = stats.readStatsState(statePath(primaryRoot(config.root)), since || null);
  // GitHub is read only with --quality: the board's Stats view runs plain `stats --json` and stays offline.
  let quality = null;
  if (flag("--quality")) {
    const limit = Number(option("--limit", "200"));
    if (!Number.isInteger(limit) || limit < 1) fail("apm-flow stats: --limit is a positive integer");
    try { quality = qualityStats({ ...readQualityInputs(makeGh(config.root), { since: since || null, limit, appSlug: config.appSlug }), since: since || null, config }); } catch (e) { fail(`apm-flow stats --quality: ${e.message}`); }
  }
  // Delivery: registry and event log only, no GitHub; null without a bounded window (--since all).
  const delivery = deliveryFrom(runRecords, merged, since, Date.now(), runs);
  if (flag("--json")) return console.log(JSON.stringify({ since: since ? new Date(since).toISOString() : null, by, groups: rows, runs, asks, permissions, delivery, ...(quality ? { quality } : {}) }, null, 2));
  return console.log(stats.format(rows, by, { runs, since }) + formatAskStats(asks) + stats.formatPermissionStats(permissions) + (delivery ? formatDelivery(delivery) : "") + (quality ? formatQuality(quality) : ""));
}

// The jobs to act on: print takes the first one named; install and uninstall take the named ones, else the config's.
function scheduleJobs(sub, named, config) {
  if (sub === "print") return named.slice(0, 1);
  return named.length ? named : config.schedule.jobs;
}

async function scheduleCommand({ sub }) {
  const [{ ctx, repoSlug, stateDir, SCHEDULE_JOBS }, schedule, { providerNames }] = await Promise.all([kit(), lib("schedule"), lib("providers")]);
  const { config } = ctx();
  const slug = repoSlug(config.root);
  const kind = option("--format", schedule.platformKind());
  const jobs = scheduleJobs(sub, positional(2), config);
  if (!jobs.length || jobs.some((j) => !SCHEDULE_JOBS.includes(j))) fail(`jobs: ${SCHEDULE_JOBS.join(", ")}`);
  const bin = fs.realpathSync(process.argv[1]);
  const tools = ["git", "gh", "node", "paseo", ...providerNames(config).map((p) => (config.providers[p]?.command || [p])[0])];
  const spec = (job) => ({
    name: schedule.unitName(slug, job),
    program: [process.execPath, bin, ...schedule.JOBS[job]],
    cwd: config.root,
    pathEnv: schedule.jobPath(tools),
    intervalMinutes: config.schedule.intervalMinutes,
    logFile: path.join(stateDir(config.root), "logs", `${job}.log`),
  });
  if (sub === "print") {
    const s = spec(jobs[0]);
    if (kind === "launchd") return console.log(schedule.renderLaunchd(s));
    if (kind === "systemd") {
      const u = schedule.renderSystemd(s);
      return console.log(`# ${s.name}.service\n${u.service}\n# ${s.name}.timer\n${u.timer}`);
    }
    return console.log(schedule.renderCron(s));
  }
  if (kind === "cron") fail(`No launchd or systemd here. Add this to your crontab:\n${jobs.map((j) => schedule.renderCron(spec(j))).join("\n")}`);
  if (sub === "install") return jobs.forEach((j) => console.log(`installed ${schedule.install(kind, spec(j)).join(", ")}`));
  if (sub === "uninstall") return jobs.forEach((j) => console.log(`removed ${schedule.uninstall(kind, schedule.unitName(slug, j)).join(", ")}`));
  return fail("schedule install|uninstall|print <job...>");
}

async function hooksCommand({ sub }) {
  if (!["install", "uninstall", "status"].includes(sub)) fail("hooks install|uninstall|status --provider <name>");
  const [{ repoRoot, loadRepoConfig }, { hooks }] = await Promise.all([kit(), lib("hooks")]);
  const provider = option("--provider");
  const scope = option("--scope", "user");
  if (!provider || !["user", "project"].includes(scope)) fail("--provider <name> [--scope user|project]");
  const root = repoRoot();
  return console.log(hooks(sub, loadRepoConfig(root), provider, scope, root));
}

async function memoryCommand({ sub }) {
  const [{ repoRoot, loadRepoConfig, memoryFile, isTracked, ctx }, { addEntry, checkMemory, collectProposals, verifierProposals }, { atomicWrite }] = await Promise.all([kit(), lib("memory"), lib("atomic-write")]);
  const root = repoRoot();
  const rel = loadRepoConfig(root).verifierMemory;
  // In a linked worktree a git-ignored memory is the primary checkout's file.
  const file = memoryFile(root, rel);
  if (sub === "path") return console.log(file === path.join(root, rel) ? rel : file);
  if (!fs.existsSync(file)) fail(`${rel} is missing. Run \`apm-flow init\` or the apm-setup skill.`);
  const text = fs.readFileSync(file, "utf8");
  if (sub === "check") {
    const problems = checkMemory(text);
    console.log(problems.length ? problems.map((p) => `- ${p}`).join("\n") : `${rel}: ok`);
    return process.exit(problems.length ? 1 : 0);
  }
  if (sub === "collect") {
    const n = option("--pr") || option("--issue");
    if (!/^\d+$/.test(n || "")) fail("memory collect --pr <n>|--issue <n>");
    const { config, gh } = ctx();
    const { text: next, added } = collectProposals(text, verifierProposals(gh.issueItems(Number(n)), config));
    if (added.length) atomicWrite(file, next);
    console.log(added.length ? `added ${added.length} to ${rel}${isTracked(root, rel) ? "; land it in a PR" : ""}` : "nothing new to add");
    return process.exit(checkMemory(next).length ? 1 : 0);
  }
  if (sub !== "add") fail("memory path|check|add|collect");
  const section = option("--section");
  const entry = positional(2).join(" ");
  const out = addEntry(text, section, entry);
  if (!out.added) return console.log("An equivalent entry exists; nothing added.");
  atomicWrite(file, out.text);
  const problems = checkMemory(out.text);
  console.log(`added to ${rel}${problems.length ? `\nnow over the limit, prune it: ${problems.join("; ")}` : ""}`);
  return process.exit(problems.length ? 1 : 0);
}

async function lintCommand() {
  const [{ lintAll }, skills] = await Promise.all([lib("lint"), lib("skills")]);
  const problems = lintAll(skills.SKILLS_SRC, skills.AGENTS_SRC, COMMANDS);
  problems.forEach((p) => console.log(p));
  console.log(problems.length ? `${problems.length} problem(s)` : "skills and agents pass");
  return process.exit(problems.length ? 1 : 0);
}

// Every command, alias included, and its handler. A handler in a module under workflow/lib/cli/ loads through lib(),
// so the kit is checked after the load. test/workflow-manifest.test.mjs reads these keys: one entry per line.
const COMMAND_TABLE = {
  help: helpCommand,
  "--help": helpCommand,
  "-h": helpCommand,
  version: versionCommand,
  "--version": versionCommand,
  setup: async (cli) => (await lib("cli/setup")).setup(cli),
  init: async (cli) => (await lib("cli/setup")).init(cli),
  config: async (cli) => (await lib("cli/config")).config(cli),
  repos: reposCommand,
  mcp: mcpCommand,
  permissions: async (cli) => (await lib("cli/config")).permissions(cli),
  profile: async (cli) => (await lib("cli/config")).profile(cli),
  override: async (cli) => (await lib("cli/config")).override(cli),
  pause: async (cli) => (await lib("cli/config")).pauseResume(cli),
  resume: async (cli) => (await lib("cli/config")).pauseResume(cli),
  defer: async (cli) => (await lib("cli/config")).defer(cli),
  undefer: async (cli) => (await lib("cli/config")).defer(cli),
  rules: async (cli) => (await lib("cli/config")).rules(cli),
  runtime: async (cli) => (await lib("cli/config")).runtime(cli),
  migrate: migrateCommand,
  model: async (cli) => (await lib("cli/config")).model(cli),
  doctor: doctorCommand,
  cleanup: cleanupCommand,
  skills: skillsCommand,
  labels: labelsCommand,
  supervisor: supervisorCommand,
  merge: mergeCommand,
  start: startCommand,
  say: sayCommand,
  status: statusCommand,
  pool: poolCommand,
  promote: promoteCommand,
  hold: holdCommand,
  work: workCommand,
  verdict: verdictCommand,
  admit: admitCommand,
  decide: decideCommand,
  engine: async (cli) => (await lib("cli/engine")).engine(cli),
  "pr-assets": prAssetsCommand,
  webhook: webhookCommand,
  "pr-label": prLabelCommand,
  "issue-state": issueStateCommand,
  ci: ciCommand,
  audit: auditCommand,
  report: reportCommand,
  notify: notifyCommand,
  quota: async (cli) => (await lib("cli/config")).quota(cli),
  corrections: prCheckCommand,
  artifacts: prCheckCommand,
  request: requestCommand,
  review: reviewCommand,
  "agy-settings": agySettingsCommand,
  state: stateCommand,
  stats: statsCommand,
  schedule: scheduleCommand,
  identity: async (cli) => (await lib("cli/identity")).identity(cli),
  hooks: hooksCommand,
  memory: memoryCommand,
  lint: lintCommand,
};

async function main() {
  if (COMMANDS.includes(argv[0]) && !["help", "version"].includes(argv[0])) await checkArgs(argv[0], argv.slice(1));
  parsed = (await lib("cli-args")).parseArgs(argv, (await lib("cli-flags")).FLAGS);
  const name = parsed.cmd ?? "help";
  if (!Object.hasOwn(COMMAND_TABLE, name)) fail(`Unknown command "${parsed.cmd}". Run apm-flow help.`);
  return COMMAND_TABLE[name](handlerContext());
}

export { main };
