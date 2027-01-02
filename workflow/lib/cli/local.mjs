// The local commands: `apm-flow repos`, `mcp`, `migrate`, `doctor`, `cleanup`, `skills`, `labels`, `stats`,
// `schedule`, `hooks`, `memory`, `lint`, `state` and `agy-settings`. bin/cli.mjs dispatches here from its
// COMMAND_TABLE and passes the handler context (the parsed command line, fail, kit, print and the other shared helpers).
import { loadChecked } from "../kit-intact.mjs";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// Every module loads through `need`: a failed load exits 75 with the install marker, and the kit is checked after each
// load, before the command acts (workflow/spec/engine.md, Kit guard).
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../${name}.mjs`);

export async function repos(cli) {
  const { flag, options, positional, fail, print } = cli;
  const r = await lib("repos");
  const json = flag("--json");
  const scanDirs = options("--scan");
  const argsLeft = positional(1);
  const action = argsLeft[0] || "list";
  const usage = "repos [list] [--json] [--scan <dir>]...\n       repos prune [--dry-run] [--json]";
  if (action === "prune" && argsLeft.length === 1) {
    const pruned = r.pruneRegistry({ env: cli.env, dryRun: flag("--dry-run") });
    return print(json ? JSON.stringify(pruned, null, 2) : r.formatPrune(pruned));
  }
  if (action !== "list" || argsLeft.length > 1) fail(usage);
  const result = r.discoverRepos({ scanDirs, env: cli.env });
  return print(json ? JSON.stringify(result, null, 2) : r.formatRepos(result));
}

// An unknown id or a bad field exits 1 with the message, as `show` does. Another error goes on.
function exitOnFollowUpError(cli, e) {
  if (e.code !== "INVALID_FOLLOW_UP" && e.code !== "NO_FOLLOW_UP") throw e;
  return cli.emit("follow-up", () => { throw new Error(`apm-flow follow-up: ${e.message}`); });
}
const trialLine = (t, id) => (t.queued ? `queued a report run for ${id}` : `queued nothing: ${t.why}`);

// `follow-up add`: the record first, then, with `--try`, one trial run. A refusal or an error of the trial never removes
// the record, and the exit code stays 0.
async function followUpAdd(cli, { fu, state, trial, by }) {
  const { flag, option, options, fail, emit } = cli;
  const json = flag("--json");
  let f;
  try {
    const at = option("--at");
    const days = option("--days");
    if (at === undefined && days !== undefined) fail("apm-flow follow-up: --days needs --at <HH:MM>");
    const schedule = at === undefined ? undefined : { time: at, days };
    f = fu.addFollowUp(state, { title: option("--title"), question: option("--question"), subject: option("--subject"), hints: options("--hint"), until: option("--until"), schedule }, { by });
  } catch (e) {
    return exitOnFollowUpError(cli, e);
  }
  if (!flag("--try")) return emit("follow-up", () => (json ? { json: f } : { out: f.id }));
  const t = await trial(f.id).catch((e) => ({ queued: false, why: `the trial failed: ${e.message}` }));
  return emit("follow-up", () => (json ? { json: { ...f, trial: t } } : { out: `${f.id}\n${trialLine(t, f.id)}` }));
}

// `follow-up missing <id> [--allow <key>]... [--ignore <key>]...`: lists the unresolved missing-permission items, or answers some.
export function followUpMissing(cli, { fm, engine, id, by, json }) {
  const { options, fail } = cli;
  const allow = options("--allow");
  const ignore = options("--ignore");
  try {
    if (!allow.length && !ignore.length) {
      const items = fm.currentMissingItems(engine, id);
      const lines = items.map((i) => {
        const why = fm.missingExplanation(i, engine.config.report?.language ?? "en");
        const status = i.pattern ? `allows ${i.pattern}, ${i.count7d} in 7d` : "not grantable";
        return [i.key, status, i.reason && `reason: ${i.reason}`, why].filter(Boolean).join("  ");
      });
      return json ? { json: { followUp: id, items } } : { out: lines.join("\n") || `no unresolved missing items on ${id}` };
    }
    const res = fm.answerMissingItems(engine, id, { allow, ignore, by });
    return json ? { json: { followUp: id, ...res } } : { out: `allowed ${res.allowed.length}, ignored ${res.ignored.length}, ${res.left.length} left on ${id}` };
  } catch (e) {
    if (e.code === "NO_FOLLOW_UP") throw e;
    return fail(`apm-flow follow-up: ${e.message}`);
  }
}

// `apm-flow follow-up`: the follow-up records in the engine state. Nothing here calls GitHub.
export async function followUp(cli) {
  const { sub, flag, option, options, arg, fail, emit, kit, env } = cli;
  const [{ stateDir, primaryRoot, repoRoot, ctx, configStore }, fu, fm, { stateOf }] = await Promise.all([kit(), lib("engine/follow-ups"), lib("engine/follow-up-missing"), lib("engine/state/index")]);
  const dir = stateDir(primaryRoot(repoRoot()));
  const state = stateOf(dir);
  // The engine as admission sees it (config, config store, state dir), for the quota gate of a trial run.
  const trialEngine = () => {
    const { config } = ctx();
    return { dir, state, config, store: configStore(config.root), now: () => Date.now() };
  };
  // One trial run, or the reason it queued nothing. An unknown id throws NO_FOLLOW_UP.
  const trial = async (followUpId) => {
    const res = await fu.tryFollowUpReport(trialEngine(), followUpId, { by });
    return res.queued ? { queued: true } : { queued: false, why: res.why };
  };
  const json = flag("--json");
  const by = option("--by", env.APM_ROLE || "maintainer");
  const id = arg(2);
  const needId = () => (id ? id : fail("follow-up: this command needs a follow-up id"));
  const run = (fn) => emit("follow-up", () => {
    try {
      return fn();
    } catch (e) {
      if (e.code === "INVALID_FOLLOW_UP" || e.code === "NO_FOLLOW_UP") fail(`apm-flow follow-up: ${e.message}`);
      throw e;
    }
  });
  if (sub === "add") return followUpAdd(cli, { fu, state, trial, by });
  if (sub === "try") {
    // One trial run now: the quota rules of a scheduled run, then the refusals of `report`. An unknown id exits 1.
    needId();
    let t;
    try {
      t = await trial(id);
    } catch (e) {
      return exitOnFollowUpError(cli, e);
    }
    return emit("follow-up", () => (json ? { json: { ...t, followUp: id } } : { out: trialLine(t, id) }));
  }
  if (sub === "edit") {
    return emit("follow-up", () => {
      if (!id || arg(3) !== undefined) throw new Error("follow-up edit needs one id");
      for (const name of ["--title", "--question", "--subject", "--until", "--by"]) {
        if (options(name).length > 1) throw new Error(`Use ${name} only once.`);
      }
      const subject = option("--subject");
      const until = option("--until");
      const hints = options("--hint");
      if (flag("--no-subject") && subject !== undefined) throw new Error("Use --subject or --no-subject.");
      if (flag("--no-until") && until !== undefined) throw new Error("Use --until or --no-until.");
      if (flag("--clear-hints") && hints.length) throw new Error("Use --hint or --clear-hints.");
      const f = fu.editFollowUp(state, id, {
        title: option("--title"), question: option("--question"),
        subject: flag("--no-subject") ? null : subject,
        until: flag("--no-until") ? null : until,
        hints: hints.length || flag("--clear-hints") ? hints : undefined,
        addHints: options("--add-hint"),
      }, { by });
      return json ? { json: f } : { out: fu.formatFollowUp(f) };
    });
  }
  if (sub === "seen") {
    // Marks the report as read by the maintainer. `--by` is accepted like on the other writes and is not stored.
    return run(() => {
      const f = fu.markFollowUpSeen(state, needId(), { at: option("--at") });
      return json ? { json: f } : { out: `seen ${f.id}  ${f.title}` };
    });
  }
  if (sub === "missing") return run(() => followUpMissing(cli, { fu, fm, state, engine: trialEngine(), id: needId(), by, json }));
  if (sub === "list") return run(() => (json ? { json: fu.listFollowUps(state) } : { out: fu.formatFollowUpList(fu.listFollowUps(state)) }));
  if (sub === "show") {
    return run(() => {
      const f = fu.getFollowUp(state, needId());
      if (!f) fail(`apm-flow follow-up: no follow-up ${id}`);
      const marked = fm.markAllowed(trialEngine(), f);
      return json ? { json: marked } : { out: fu.formatFollowUp(marked) };
    });
  }
  if (sub === "schedule") {
    return run(() => {
      needId();
      const on = flag("--on");
      const off = flag("--off");
      const at = option("--at");
      if ([on, off, at !== undefined].filter(Boolean).length !== 1) fail("apm-flow follow-up: schedule takes exactly one of --at <HH:MM>, --off or --on");
      const f = fu.scheduleFollowUp(state, id, at !== undefined ? { time: at, days: option("--days") } : { on });
      return json ? { json: f } : { out: fu.formatFollowUp(f) };
    });
  }
  if (sub === "report") {
    // Queues one follow-up run; the engine's next tick starts it. An unknown id exits 1.
    needId();
    let res;
    try {
      res = await fu.queueFollowUpReport(state, id, { by });
    } catch (e) {
      // An unknown id exits 1, like `show`.
      if (e.code !== "INVALID_FOLLOW_UP" && e.code !== "NO_FOLLOW_UP") throw e;
      return emit("follow-up", () => { throw new Error(`apm-flow follow-up: ${e.message}`); });
    }
    return emit("follow-up", () => (json
      ? { json: res.queued ? { queued: true, followUp: id } : { queued: false, followUp: id, why: res.why } }
      : { out: res.queued ? `queued a report run for ${id}` : `queued nothing: ${res.why}` }));
  }
  if (sub === "remove") {
    return run(() => {
      const f = fu.removeFollowUp(state, needId(), { by });
      return { out: `removed ${f.id}  ${f.title}` };
    });
  }
  return fail(await cli.usage(cli.cmd));
}

export async function mcp(cli) {
  const { flag, option, options, positional, fail, print } = cli;
  const [servers, mcpAuth] = await Promise.all([lib("mcp"), lib("mcp-auth")]);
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
  if (action === "auth" && argsLeft.length === 1) return mcpAuth.authCommand(inventory, { expiredOnly, dryRun }, print);
  if (action !== "list" || argsLeft.length > 1) {
    fail("mcp list [--json] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--no-probe]\n       mcp auth [--expired-only] [--provider <name>] [--repo <slug|path>] [--scan <dir>]... [--dry-run]");
  }
  const result = servers.inventoryMcpServers(inventory);
  return print(json ? JSON.stringify(result, null, 2) : servers.formatMcpInventory(result));
}

export async function migrate(cli) {
  const { cmd, flag, option, options, emit, kit } = cli;
  const [{ v2ctx, byLogin, stateDir }, v2] = await Promise.all([kit(), lib("config/commands")]);
  const { store, root, primary } = v2ctx();
  const apply = flag("--apply");
  const force = flag("--force");
  const json = flag("--json");
  const name = option("--name", "default");
  const by = byLogin(root);
  return emit(cmd, () => {
    const answers = v2.parseLayoutAnswers({ pick: options("--pick"), perRepo: options("--per-repo"), rename: options("--rename"), default: options("--default") });
    return v2.migrate(store, { apply, force, json, name, by, explicit: force || name !== "default", primary, stateDir: stateDir(primary || root), all: flag("--all"), answers });
  });
}

export async function doctor(cli) {
  const { flag, kit, print } = cli;
  const [{ repoRoot, repos: knownRepos, ignore }, { failures, formatDoctor, runDoctor }, skills] = await Promise.all([kit(), lib("doctor"), lib("skills")]);
  try {
    knownRepos.tryRegisterRepo(repoRoot(), { env: cli.env });
  } catch (e) {
    ignore("not inside a repository: doctor runs without registering one", e);
  }
  const results = runDoctor({ offline: flag("--offline") });
  print(flag("--json") ? JSON.stringify({ ok: !failures(results).length, version: skills.VERSION, checks: results }, null, 2) : formatDoctor(results));
  return failures(results).length ? 1 : 0;
}

// `apm-flow test`: runs `commands.test` of the default branch in the checkout root, inside a host-wide test slot. The
// default-branch read keeps a PR from choosing or emptying the command it runs (the implementer's `test` is pre-allowed).
export async function test(cli) {
  const { kit, fail, positional } = cli;
  if (positional(1).length) fail("test (no arguments: it runs commands.test)");
  const [{ loadConfig, repoRoot, primaryRoot }, { runTest, containerSettings }] = await Promise.all([kit(), lib("test-slot")]);
  const root = repoRoot();
  const config = loadConfig(root, { fromBase: true });
  for (const w of config.v2.warnings) cli.errPrint(`warning: ${w}`);
  // In a linked worktree the config file of the working tree is the PR's own copy. It is the source only when no base
  // commit is recorded or the recorded one cannot be read: the command then could be one the branch chose.
  const example = config.files.example;
  if (primaryRoot(root) !== root && example && path.isAbsolute(example)) fail(`apm-flow test: no readable default-branch config is recorded for this repository, so it will not run ${path.relative(root, example)} of this branch. Wait for the engine to record the default branch, or ask a maintainer to run the tests.`);
  const { stateDir } = await kit();
  const { withFileLock } = await lib("mutex");
  return runTest({
    command: config.commands.test, cwd: root, testSlots: config.engine?.hostLoad?.testSlots ?? null, env: cli.env, stderr: cli.stderr,
    ...containerSettings(config, root),
    onEnd: (record) => appendTestRun(() => stateDir(primaryRoot(root)), () => ({ ...record, head: headOf(root) }), cli.stderr, withFileLock),
  });
}

// The run log of `apm-flow test`: one JSON line for each full run in the state directory of the primary checkout. The
// host-load experiment reads it (scripts/host-load-experiment.mjs). A failed write prints one warning line and nothing else.
const TEST_RUNS_FILE = "test-runs.jsonl";
// `dirOf()` and `recordOf()` run inside the guard: `stateDir` makes folders and can fail (a file named `logs` there).
function appendTestRun(dirOf, recordOf, stderr, withFileLock) {
  try {
    const dir = dirOf();
    const line = `${JSON.stringify(recordOf())}\n`;
    withFileLock(dir, "test-runs.lock", () => fs.appendFileSync(path.join(dir, TEST_RUNS_FILE), line), { timeoutMs: 2000 });
  } catch (e) {
    stderr.write(`warning: the test run log was not written (${e.code ?? e.message})\n`);
  }
}

// The head of the checkout, or null when git cannot say.
function headOf(root) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

export async function cleanup(cli) {
  const { flag, fail, usage, kit, print } = cli;
  if (flag("--session-tmp") && !flag("--orphans")) {
    // Needs no repository and no engine snapshot.
    const { findSessionTmp, removeSessionTmp, describeSessionTmp } = await lib("session-tmp");
    const dryRun = flag("--dry-run");
    const result = dryRun ? findSessionTmp() : removeSessionTmp();
    print(describeSessionTmp(result, { dryRun, json: flag("--json") }));
    return result.probeError ? 1 : 0;
  }
  const [{ loadRepoConfig, primaryRoot, stateDir }, { defaultProbe }, { cleanupOrphans }] = await Promise.all([kit(), lib("doctor"), lib("orphans")]);
  if (!flag("--orphans")) fail(`apm-flow cleanup: say what to clean\n${await usage("cleanup")}`);
  const config = loadRepoConfig();
  const out = cleanupOrphans({ config, dir: stateDir(primaryRoot(config.root)), run: defaultProbe().run, force: flag("--force"), json: flag("--json") });
  print(out.text);
  return out.code;
}

export async function skills(cli) {
  const { sub, arg, flag, option, fail, kit, print } = cli;
  const [{ repoRoot, loadRepoConfig, ctx, primaryRoot, stateDir, CONFIG_PATH }, { skillsReport }, { listRuns: listEngineRuns }, { providerNames }, kitSkills] = await Promise.all([kit(), lib("skill-check"), lib("engine/runs"), lib("providers"), lib("skills")]);
  if (sub === "check") return print(skillsReport({ ...ctx(), pr: arg(2), json: flag("--json"), runsOf: (config) => listEngineRuns(stateDir(primaryRoot(config.root))) }));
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
    root = cli.cwd;
  }
  if (!provider) fail(`--provider is required: ${providerNames(config).join(", ")}`);
  if (sub === "install" || sub === "update") return kitSkills.install(config, provider, scope, root, { force }).forEach((e) => print(`installed ${e}`));
  if (sub === "uninstall") return kitSkills.formatUninstall(kitSkills.uninstallDetailed(config, provider, scope, root)).forEach((l) => print(l));
  if (sub === "list") return kitSkills.installed(config, provider, scope, root).forEach((u) => print(kitSkills.formatInstalled(u)));
  return fail("skills install|update|uninstall|list --provider <name> [--scope user|project] | skills check <pr> [--json]");
}

export async function labels(cli) {
  const { sub, flag, fail, kit, print } = cli;
  const [{ ctx }, { labelsCheck, labelsSync }] = await Promise.all([kit(), lib("ops")]);
  const { config, gh } = ctx();
  if (sub === "sync") {
    const r = labelsSync(config, gh, { prune: flag("--prune"), dryRun: flag("--dry-run") });
    r.steps.forEach((s) => print(s));
    r.warnings.forEach((w) => print(`warning: ${w}`));
    return print(r.steps.length ? "" : "labels already in sync");
  }
  if (sub === "check") {
    const r = labelsCheck(config, gh);
    if (flag("--json")) print(JSON.stringify(r, null, 2));
    else [...r.problems, ...r.warnings.map((w) => `warning: ${w}`)].forEach((l) => print(l));
    return r.problems.length ? 1 : 0;
  }
  return fail("labels sync|check");
}

// For agy runs the supervisor starts itself (a verifier, a planner): pass the printed file with --settings.
export async function agySettings(cli) {
  const { option, fail, print } = cli;
  const role = option("--role", "");
  if (!role) fail("agy-settings --role <role> [--cwd <dir>]");
  const [{ loadConfig, primaryRoot }, agy] = await Promise.all([cli.kit(), lib("agysettings")]);
  const cwd = path.resolve(cli.cwd, option("--cwd", cli.cwd));
  // The rules, the paths and the commands all come from the primary checkout of <dir>'s repository, never from a
  // PR branch's own config, which could widen what its verifier may read.
  try {
    return print(agy.writeRoleSettings(loadConfig(primaryRoot(cwd)), role, cwd, cli.env));
  } catch (e) {
    return fail(e.message);
  }
}

export async function state(cli) {
  const { sub, print } = cli;
  const [{ repoRoot, primaryRoot, configStore, stateDir }, { exportState }] = await Promise.all([cli.kit(), lib("engine/cli")]);
  return print(sub === "export" ? exportState(stateDir(primaryRoot(repoRoot())), configStore(repoRoot())) : stateDir(repoRoot()));
}

async function statsSlowRpc(cli) {
  const { flag, option, fail, print } = cli;
  const [runStats, { daemonLogFiles, slowRpcReport }] = await Promise.all([lib("stats"), lib("slow-rpc")]);
  let slowSince;
  try { slowSince = runStats.parseSince(option("--since", "7d")); } catch (e) { fail(`apm-flow stats: ${e.message}`); }
  return print(slowRpcReport(daemonLogFiles({ env: cli.env }), { since: slowSince, method: option("--method", ""), json: flag("--json") }));
}

// Yesterday is a calendar-day window, not a duration: the incompatible views exit before any work.
function rejectYesterdayMix(sinceArg, flag, fail) {
  if (sinceArg !== "yesterday") return;
  for (const name of ["--flow", "--tabs", "--slow-rpc", "--quality"]) {
    if (flag(name)) fail(`apm-flow stats: --since yesterday cannot be used with ${name}`);
  }
}

// Explicit bounds (--until, --previous-since) name one fixed window, so the views that read their own window cannot join it.
function rejectBoundsMix(sinceArg, flag, option, fail) {
  const named = ["--until", "--previous-since"].filter((name) => option(name) !== undefined);
  if (!named.length) return;
  if (sinceArg === "yesterday") fail(`apm-flow stats: ${named[0]} cannot be used with --since yesterday`);
  for (const name of ["--flow", "--tabs", "--slow-rpc", "--quality"]) {
    if (flag(name)) fail(`apm-flow stats: ${named[0]} cannot be used with ${name}`);
  }
}

// The stats window for a `--since` value: { since, until, previous }. Explicit bounds (--until, --previous-since) name
// the whole window. Without them only yesterday has an upper bound (the previous full calendar day); every other input
// is an open window with a null `until`.
function statsWindow(runStats, { sinceArg, until, previousSince, now, timeZone }, fail) {
  try {
    const bounds = runStats.parseExplicitBounds({ since: sinceArg, until, previousSince }, now);
    if (bounds) return bounds;
    const window = runStats.parseStatsWindow(sinceArg, now, timeZone);
    return { since: window.since, until: window.until, previous: window.previous ?? null };
  } catch (e) {
    return fail(`apm-flow stats: ${e.message}`);
  }
}

// GitHub is read only with --quality: the board's Stats view runs plain `stats --json` and stays offline.
async function statsQuality(cli, deps, config, since) {
  const { flag, option, fail } = cli;
  if (!flag("--quality")) return null;
  const limit = Number(option("--limit", "200"));
  if (!Number.isInteger(limit) || limit < 1) fail("apm-flow stats: --limit is a positive integer");
  try {
    return deps.qualityStats({ ...deps.readQualityInputs(deps.makeGh(config.root), { since: since || null, limit, appSlug: config.appSlug }), since: since || null, config });
  } catch (e) {
    return fail(`apm-flow stats --quality: ${e.message}`);
  }
}

export async function stats(cli) {
  const { flag, option, fail, kit, print } = cli;
  const sinceArg = option("--since", "30d");
  rejectYesterdayMix(sinceArg, flag, fail);
  rejectBoundsMix(sinceArg, flag, option, fail);
  // --slow-rpc reads Paseo's daemon.log in-process (no GitHub, no write, no repo config); the default window is 7 days.
  if (flag("--slow-rpc")) return statsSlowRpc(cli);
  const [{ loadRepoConfig, primaryRoot, stateDir, statePath, makeGh }, runStats, { flowReport }, { listRuns: listEngineRuns }, { deliveryFrom, formatDelivery }, { formatQuality, qualityStats, readQualityInputs }, { formatAskStats }] = await Promise.all([kit(), lib("stats"), lib("flow-stats"), lib("engine/runs"), lib("delivery-stats"), lib("quality"), lib("engine/asktimeout")]);
  const config = loadRepoConfig();
  const by = option("--by", "role");
  if (!runStats.GROUP_BY.includes(by)) fail(`apm-flow stats: --by is one of ${runStats.GROUP_BY.join(", ")}`);
  const { since, until, previous } = statsWindow(runStats, { sinceArg, until: option("--until"), previousSince: option("--previous-since"), now: Date.now(), timeZone: config.report?.timeZone }, fail);
  const timeZone = runStats.statsTimeZone(config.report?.timeZone);
  // --tabs reads only the board's tab open log in the state directory (no GitHub, no write); the default window is 14 days.
  if (flag("--tabs")) {
    let tabsSince;
    try { tabsSince = runStats.parseSince(option("--since", "14d")); } catch (e) { fail(`apm-flow stats: ${e.message}`); }
    const [{ stateOf }, { tabsReport }] = await Promise.all([lib("engine/state/index"), lib("tab-stats")]);
    return print(tabsReport(stateOf(statePath(primaryRoot(config.root))), { since: tabsSince, json: flag("--json") }));
  }
  // --flow reads only the engine's run registry: turns per PR, handover to verifier, handovers no verifier ran on.
  if (flag("--flow")) return print(flowReport(listEngineRuns(stateDir(primaryRoot(config.root))), { since: since || 0, json: flag("--json") }));
  // The run records first: they name the Paseo worktrees and sessions of the engine's runs, which collect() also reads.
  const { runRecords, merged, permissions, asks } = runStats.readStatsState(statePath(primaryRoot(config.root)), since || null, until);
  const runs = runStats.collect(config, { root: primaryRoot(config.root), since, until, runRecords });
  const rows = runStats.group(runs, by);
  const quality = await statsQuality(cli, { makeGh, qualityStats, readQualityInputs }, config, since);
  // Delivery: registry and event log only, no GitHub; null without a bounded window (--since all).
  const delivery = since ? deliveryFrom(runRecords, merged, since, until ?? Date.now(), { transcripts: runs, previous, timeZone }) : null;
  if (flag("--json")) return print(JSON.stringify({ since: since ? new Date(since).toISOString() : null, until: until ? new Date(until).toISOString() : null, by, groups: rows, runs, asks, permissions, delivery, ...(quality ? { quality } : {}) }, null, 2));
  return print(runStats.format(rows, by, { runs, since }) + formatAskStats(asks) + runStats.formatPermissionStats(permissions) + (delivery ? formatDelivery(delivery) : "") + (quality ? formatQuality(quality) : ""));
}

// The jobs to act on: print takes the first one named; install and uninstall take the named ones, else the config's.
function scheduleJobs(sub, named, config) {
  if (sub === "print") return named.slice(0, 1);
  return named.length ? named : config.schedule.jobs;
}

export async function schedule(cli) {
  const { sub, option, positional, fail, kit, print } = cli;
  const [{ ctx, repoSlug, stateDir, SCHEDULE_JOBS }, units, { providerNames }] = await Promise.all([kit(), lib("schedule"), lib("providers")]);
  const { config } = ctx();
  const slug = repoSlug(config.root);
  const kind = option("--format", units.platformKind());
  const jobs = scheduleJobs(sub, positional(2), config);
  if (!jobs.length || jobs.some((j) => !SCHEDULE_JOBS.includes(j))) fail(`jobs: ${SCHEDULE_JOBS.join(", ")}`);
  const bin = cli.bin;
  const tools = ["git", "gh", "node", "paseo", ...providerNames(config).map((p) => (config.providers[p]?.command || [p])[0])];
  const spec = (job) => ({
    name: units.unitName(slug, job),
    program: [process.execPath, bin, ...units.JOBS[job]],
    cwd: config.root,
    pathEnv: units.jobPath(tools),
    intervalMinutes: config.schedule.intervalMinutes,
    logFile: path.join(stateDir(config.root), "logs", `${job}.log`),
  });
  if (sub === "print") {
    const s = spec(jobs[0]);
    if (kind === "launchd") return print(units.renderLaunchd(s));
    if (kind === "systemd") {
      const u = units.renderSystemd(s);
      return print(`# ${s.name}.service\n${u.service}\n# ${s.name}.timer\n${u.timer}`);
    }
    return print(units.renderCron(s));
  }
  if (kind === "cron") fail(`No launchd or systemd here. Add this to your crontab:\n${jobs.map((j) => units.renderCron(spec(j))).join("\n")}`);
  if (sub === "install") return jobs.forEach((j) => print(`installed ${units.install(kind, spec(j)).join(", ")}`));
  if (sub === "uninstall") return jobs.forEach((j) => print(`removed ${units.uninstall(kind, units.unitName(slug, j)).join(", ")}`));
  return fail("schedule install|uninstall|print <job...>");
}

export async function hooks(cli) {
  const { sub, option, fail, kit, print } = cli;
  if (!["install", "uninstall", "status"].includes(sub)) fail("hooks install|uninstall|status --provider <name>");
  const [{ repoRoot, loadRepoConfig }, { hooks: runHooks }] = await Promise.all([kit(), lib("hooks")]);
  const provider = option("--provider");
  const scope = option("--scope", "user");
  if (!provider || !["user", "project"].includes(scope)) fail("--provider <name> [--scope user|project]");
  const root = repoRoot();
  return print(runHooks(sub, loadRepoConfig(root), provider, scope, root));
}

function printMemoryCheck(print, problems, rel) {
  print(problems.length ? problems.map(p => `- ${p}`).join("\n") : `${rel}: ok`);
  return problems.length ? 1 : 0;
}

function pruneMemory(cli, { root, rel, file, text, memoryLib, loadRepoConfig, atomicWrite }) {
  const { option, positional, fail, print } = cli;
  const { proposePrune, applyPrune, checkMemory } = memoryLib;
  const out = option("--out");
  const apply = option("--apply");
  if (cli.options("--out").length + cli.options("--apply").length > 1 || positional(2).length) fail("memory prune [--out <file>|--apply <file>]");
  if (apply) {
    const proposal = JSON.parse(fs.readFileSync(apply, "utf8"));
    const next = applyPrune(fs.readFileSync(file, "utf8"), proposal);
    if (proposal.actions.length) atomicWrite(file, next);
    return printMemoryCheck(print, checkMemory(fs.readFileSync(file, "utf8")), rel);
  }
  const checks = Object.values(loadRepoConfig(root).checks ?? {}).filter(c => typeof c === "string");
  const proposal = proposePrune(text, {
    checks,
    missing: source => !source.split("/").includes("..") && !fs.existsSync(path.join(root, source)),
  });
  if (out) {
    const target = path.join(fs.realpathSync(path.dirname(out)), path.basename(out));
    if (target === fs.realpathSync(file) || fs.existsSync(out) && fs.realpathSync(out) === fs.realpathSync(file)) fail("Choose a separate proposal file");
    atomicWrite(out, JSON.stringify(proposal, null, 2) + "\n");
  }
  for (const a of proposal.actions) print(`${a.action} ${a.line} ${a.text} ${a.keep ? "into line " + a.keep : ""} (${a.reason})`);
  return print(`Projected: ${proposal.projected.lines} lines, ${proposal.projected.bytes} bytes`);
}

function collectMessage(rel, added, merged, needsPR) {
  const message = `added ${added.length}, merged ${merged.length} in ${rel}`;
  return needsPR ? `${message}; land it in a PR` : message;
}

export async function memory(cli) {
  const { sub, option, positional, fail, kit, print } = cli;
  const [{ repoRoot, loadRepoConfig, memoryFile, isTracked, ctx }, memoryLib, { atomicWrite }] = await Promise.all([kit(), lib("memory"), lib("atomic-write")]);
  const { addEntry, checkMemory, collectProposals, verifierProposals, pruneWarning } = memoryLib;
  const root = repoRoot();
  const rel = loadRepoConfig(root).verifierMemory;
  // In a linked worktree a git-ignored memory is the primary checkout's file.
  const file = memoryFile(root, rel);
  if (sub === "path") return print(file === path.join(root, rel) ? rel : file);
  if (!fs.existsSync(file)) fail(`${rel} is missing. Run \`apm-flow init\` or the apm-setup skill.`);
  const text = fs.readFileSync(file, "utf8");
  if (sub === "prune") return pruneMemory(cli, { root, rel, file, text, memoryLib, loadRepoConfig, atomicWrite });
  if (sub === "check") {
    return printMemoryCheck(print, checkMemory(text), rel);
  }
  if (sub === "collect") {
    const n = option("--pr") || option("--issue");
    if (!/^\d+$/.test(n || "")) fail("memory collect --pr <n>|--issue <n>");
    const { config, gh } = ctx();
    const { text: next, added, merged } = collectProposals(text, verifierProposals(gh.issueItems(Number(n)), config));
    if (next !== text) atomicWrite(file, next);
    print(collectMessage(rel, added, merged, next !== text && isTracked(root, rel)));
    const warning = pruneWarning(next);
    if (warning) print(warning);
    return checkMemory(next).length ? 1 : 0;
  }
  if (sub !== "add") fail("memory path|check|add|collect");
  const section = option("--section");
  const entry = positional(2).join(" ");
  const out = addEntry(text, section, entry);
  if (!out.added && !out.merged) return print("An equivalent entry exists; nothing added.");
  atomicWrite(file, out.text);
  const problems = checkMemory(out.text);
  const message = out.merged
    ? `repeats line ${out.merged.line}; added ${out.merged.sources.join(", ")} to it`
    : `added to ${rel}`;
  print(message + (problems.length ? `\nnow over the limit, prune it: ${problems.join("; ")}` : ""));
  return problems.length ? 1 : 0;
}

export async function lint(cli) {
  const { print } = cli;
  const [{ lintAll }, kitSkills, { COMMANDS }] = await Promise.all([lib("lint"), lib("skills"), lib("manifest")]);
  const problems = lintAll(kitSkills.SKILLS_SRC, kitSkills.AGENTS_SRC, COMMANDS);
  problems.forEach((p) => print(p));
  print(problems.length ? `${problems.length} problem(s)` : "skills and agents pass");
  return problems.length ? 1 : 0;
}
