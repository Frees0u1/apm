// `apm-flow engine`: the engine's tick, broker, reads and run controls. bin/cli.mjs dispatches here from its
// COMMAND_TABLE and passes the handler context (the parsed command line, fail, kit, withBackend, print and the other
// shared helpers). Every backend connection goes through the context's withBackend, which checks the kit after connecting.
import { loadChecked } from "../kit-intact.mjs";
import os from "node:os";

// Every module loads through `need`: a failed load exits 75 with the install marker, and the kit is checked after each
// load, before the command acts (workflow/spec/engine.md, Kit guard).
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../${name}.mjs`);

const USAGE = "engine broker --paseo [--agent <id>] [--json] | tick [--no-refresh] [--snapshot-max-age <sec>] [--paseo] [--json] | quiesce [--for <dur>] [--reason <text>] [--wait [--timeout <dur>]] | quiesce --off | non-blocking [--on|--off] [--wait <duration|minutes>] [--by <who>] [--json] | status [--json] | panel [--live] [--json] | runs [--all] [--state <s,...>] [--json] [--rows [--attention] [--since <ISO|24h>] [--before <run>] [--limit <n>]] | asks [--json] | serve --stdio | run <id> [--json] | signals [--all] [--json] | line --at <ISO> [--json] | line --events [--since <ISO>] [--issue <n>] [--since-merge <pr>] [--json] | line --brief --issue <n> [--json] | project | ack <key>... [--by <who>] | cancel <run> [--by <who>] | retry <run> [--by <who>] | handoff <run> [--to <provider>] [--json] [--by <who>] | handoff --issue <n> | --from <provider> | --job <queue key> | --pr <n> [--to <provider>] [--yes] [--json] [--by <who>] | permission <run|supervisor> <request> deny|once|always [--by <who>] [--note <text>] [--draft '<json>' (once, a held issue filing: the edited title, type, labels, body)] [--shown '<json>' (a held issue filing: the draft the answer was read against)] [--pattern <glob>] [--decision allow|ask|deny] [--role <role|*>] [--scope local|repo]";

async function nonBlocking(cli, { primaryRoot, stateDir }) {
  const [{ ctx, byLogin }, { runNonBlockingCli }] = await Promise.all([cli.kit(), lib("engine/cli")]);
  return cli.print(runNonBlockingCli({ on: cli.flag("--on"), off: cli.flag("--off"), wait: cli.option("--wait", null), by: cli.option("--by", null), json: cli.flag("--json"), loadCtx: ctx, stateDirOf: stateDir, primaryRootOf: primaryRoot, byLoginOf: byLogin, fail: cli.fail }));
}

// The fast path: answer pending permission requests from local state, no GitHub call (design 7.3).
async function broker(cli, { primaryRoot, configStore, stateDir }) {
  const { withBackend } = cli;
  if (!cli.flag("--paseo")) cli.fail("engine broker --paseo [--agent <id>] [--json]");
  const [{ ctx }, { cliEngine }, { brokerPass }] = await Promise.all([cli.kit(), lib("engine/cli"), lib("engine/tick")]);
  const { config } = ctx();
  const dir = stateDir(primaryRoot(config.root));
  await withBackend({}, async (backend) => {
    const engine = cliEngine(config, null, dir, { store: configStore(config.root), refresh: false, backend });
    const r = await brokerPass(engine, { agent: cli.option("--agent", null) });
    if (cli.flag("--json")) cli.print(JSON.stringify(r));
    else cli.print(`broker: ${r.runs} ${r.runs === 1 ? "run" : "runs"} checked, ${r.pending} waiting for you`);
  });
  return 0;
}

function snapshotMaxAge(cli) {
  const rawMaxAge = cli.option("--snapshot-max-age");
  if (rawMaxAge === null || rawMaxAge === undefined) return 0;
  const sec = Number(rawMaxAge);
  if (!Number.isFinite(sec) || sec < 0) cli.fail(`--snapshot-max-age must be a non-negative number of seconds (got ${rawMaxAge})`);
  return sec * 1000;
}

// Engine reads use the GitHub App's installation token when identity: app, keeping the maintainer's personal
// GraphQL quota for personal actions (approve, Move).
async function readsAs(cli, { config, gh, botGh, firstLine }) {
  if (config.identity !== "app") return { readGh: gh, readIdentity: "user" };
  try {
    return { readGh: await botGh(config), readIdentity: "app" };
  } catch (e) {
    cli.errPrint(`warning: could not mint GitHub App token for engine reads (${firstLine(e)}); falling back to user gh`);
    return { readGh: gh, readIdentity: "user" };
  }
}

function printTick(cli, r) {
  if (cli.flag("--json")) return cli.print(JSON.stringify(r, null, 2));
  if (r.skipped === "quiesced") return cli.print(`tick skipped: the engine is quiesced until ${r.until}${r.reason ? ` (${r.reason})` : ""}`);
  if (r.skipped) return cli.print(`tick skipped: another engine holds the lease (${r.holder.host} pid ${r.holder.pid} since ${r.holder.at})`);
  const prom = r.promoted?.length ? ` · promoted ${r.promoted.length}` : "";
  cli.print(`tick ${r.durationMs} ms · snapshot ${r.snapshot ? `${r.snapshot.issues} issues, ${r.snapshot.prs} PRs` : "none"} · reconciled ${r.reconciled.length} · collected ${r.collected.length} · routed ${r.routed.length} · admitted ${r.admitted.length}${prom} · new signals ${r.signals.length}`);
  for (const e of r.errors) cli.errPrint(`error in ${e.step}: ${e.error}`);
  // A config warning is no error: the tick ran, and the exit code stays 0.
  for (const w of r.health?.configWarnings ?? []) cli.errPrint(`warning: config: ${w}`);
}

async function tick(cli, { primaryRoot, configStore, stateDir }) {
  const { withBackend } = cli;
  const [kit, { cliEngine }, { tick: engineTick }, { botGh }, { firstLine }, { loadWithBaseRefresh, describeRefresh }, { modeFromEnv }] = await Promise.all([cli.kit(), lib("engine/cli"), lib("engine/tick"), lib("engine/publisher"), need("../../../shared/helpers.mjs"), lib("config/repo-base"), lib("engine/snapshot-policy")]);
  const snapshotMaxAgeMs = snapshotMaxAge(cli);
  // The tick alone records a newer default-branch commit when the config at the recorded one is invalid: a merged fix
  // then takes effect with no maintainer step (workflow/spec/config.md).
  const root = kit.repoRoot();
  const { config, refreshed } = loadWithBaseRefresh(() => kit.loadRepoConfig(root), root, stateDir(primaryRoot(root)));
  if (refreshed) cli.errPrint(describeRefresh({ branch: refreshed.branch, sha: refreshed.to }));
  const gh = kit.makeGh(config.root);
  const { readGh, readIdentity } = await readsAs(cli, { config, gh, botGh, firstLine });
  const dir = stateDir(primaryRoot(config.root));
  // --paseo: start admitted work as Paseo agents over the engine's own daemon connection (the board's engine
  // host runs every tick this way); without it the tick starts nothing.
  const r = await withBackend({ enabled: cli.flag("--paseo"), reconnect: true, cliUsage: true }, (backend) => engineTick(cliEngine(config, readGh, dir, { store: configStore(config.root), refresh: !cli.flag("--no-refresh"), snapshotMaxAgeMs, snapshotMode: modeFromEnv(), readIdentity, backend })));
  printTick(cli, r);
  return r.errors.length ? 1 : 0;
}

async function serve(cli, { repoRoot }) {
  if (!cli.flag("--stdio")) cli.fail("engine serve --stdio");
  const [{ serve: serveStdio }, { VERSION }] = await Promise.all([lib("engine/serve"), lib("skills")]);
  return serveStdio({ input: process.stdin, output: cli.stdout, root: repoRoot(), deps: { version: VERSION } });
}

async function panel(cli, { repoRoot, primaryRoot, loadConfig, configStore, stateDir }) {
  const { panelOutput } = await lib("engine/panel");
  const root = repoRoot();
  const input = { config: loadConfig(root), dir: stateDir(primaryRoot(root)), store: configStore(root) };
  try { return cli.print(JSON.stringify(panelOutput(input, { live: cli.flag("--live"), part: cli.option("--part", null) }))); } catch (e) { if (!e.usage) throw e; cli.fail(e.message); }
}

async function retry(cli, { repoRoot }, dir) {
  const [{ byLogin }, { retryRun }] = await Promise.all([cli.kit(), lib("engine/control")]);
  const by = byLogin(repoRoot());
  const id = cli.positional(2)[0];
  if (!id) cli.fail(USAGE);
  try {
    const job = retryRun(dir, id, { by });
    return cli.print(`queued attempt ${job.attempt} of run ${id}; the engine starts it when admit() allows`);
  } catch (e) {
    if (["NO_RUN", "NOT_RETRYABLE"].includes(e.code)) cli.fail(e.message);
    throw e;
  }
}

// cancel, permission and handoff <run> act on the run's agent through the backend factory.
async function runAction(cli, { repoRoot, loadConfig, configStore }, dir) {
  const { sub, withBackend } = cli;
  const [{ byLogin }, { runEngineActionCli }] = await Promise.all([cli.kit(), lib("engine/cli")]);
  const root = repoRoot();
  const [id, request, answer] = cli.positional(2);
  if (!id || (sub === "permission" && (!request || !answer))) cli.fail(USAGE);
  return cli.print(await runEngineActionCli({ sub, id, request, answer, dir, root, by: byLogin(root), option: cli.option, flag: cli.flag, fail: cli.fail, withBackend, loadConfig, store: configStore(root) }));
}

// handoff --issue <n>, --from <provider>, --job <key> or --pr <n> moves bound work or a queued job to another provider;
// handoff <run> acts on one run.
async function handoff(cli, base, dir) {
  const { repoRoot, loadConfig, configStore } = base;
  if (!["--issue", "--from", "--job", "--pr"].some((f) => cli.parsed.values.has(f))) return runAction(cli, base, dir);
  const { option, flag } = cli;
  const { text, code } = (await lib("engine/cli")).runHandoffCli({ issue: option("--issue", null), from: option("--from", null), job: option("--job", null), pr: option("--pr", null), to: option("--to", null), yes: flag("--yes"), json: flag("--json"), runId: cli.positional(2)[0], engine: { dir, config: loadConfig(repoRoot()), store: configStore(repoRoot()), now: () => Date.now() }, by: (await cli.kit()).byLogin(repoRoot()), fail: cli.fail });
  cli.print(text);
  return code;
}

// The repository's Paseo project for the engine's role checkouts (`<repo>/agents`), made if missing; setup runs this.
async function project(cli, { repoRoot }, dir) {
  const { withBackend } = cli;
  const [{ agentProject }, { repoSlug }] = await Promise.all([lib("engine/agent-projects"), lib("state")]);
  return withBackend({}, async (backend) => {
    const p = agentProject(dir, repoSlug(repoRoot()));
    await backend.ensureProject(p);
    return cli.print(`Paseo project ready: ${p.name}`);
  });
}

async function ack(cli, _base, dir) {
  const engineSignals = await lib("engine/signals");
  const agentId = cli.env.PASEO_AGENT_ID;
  const by = cli.option("--by", agentId ? `supervisor:${agentId.slice(0, 8)}` : os.userInfo().username);
  const keys = cli.positional(2);
  if (!keys.length) cli.fail(USAGE);
  const r = engineSignals.ackSignals(dir, keys, { by });
  if (r.missing.length) cli.errPrint(`not queued: ${r.missing.join(", ")}`);
  if (r.acked.length) cli.print(`acked ${r.acked.join(", ")}`);
  return r.missing.length ? 1 : 0;
}

// Sub-commands that find their own state directory.
const OWN_STATE = { "non-blocking": nonBlocking, broker, tick, serve };
// Sub-commands on the primary checkout's state directory, after the reads (engine/reads.mjs ENGINE_READS).
const ON_STATE = { panel, retry, handoff, cancel: runAction, permission: runAction, project, ack };

export async function engine(cli) {
  const { sub } = cli;
  // Reads load only the config and state helpers; a sub-command that does more loads the rest in its own handler.
  const { repoRoot, primaryRoot, loadConfig, configStore, stateDir, statePath } = await cli.kit();
  const base = { repoRoot, primaryRoot, loadConfig, configStore, stateDir };
  if (Object.hasOwn(OWN_STATE, sub)) return OWN_STATE[sub](cli, base);
  const dir = (["line", "rebuild-line", "merge-queue"].includes(sub) ? statePath : stateDir)(primaryRoot(repoRoot()));
  const { ENGINE_READS, engineRead } = await lib("engine/reads");
  if (!sub || ENGINE_READS.includes(sub)) return cli.emit("engine", () => engineRead(sub, dir, { flag: cli.flag, option: cli.option, positional: cli.positional }, USAGE));
  if (Object.hasOwn(ON_STATE, sub)) return ON_STATE[sub](cli, base, dir);
  return cli.fail(USAGE);
}
