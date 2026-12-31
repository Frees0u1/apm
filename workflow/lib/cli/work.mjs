// The work commands: `apm-flow supervisor`, `merge`, `start`, `say`, `status`, `pool`, `promote`, `hold`, `work`,
// `verdict`, `admit` and `decide`. bin/cli.mjs dispatches here from its COMMAND_TABLE and passes the handler context
// (the parsed command line, fail, kit, withBackend, print and the other shared helpers).
import { loadChecked } from "../kit-intact.mjs";
import os from "node:os";

// Every module loads through `need`: a failed load exits 75 with the install marker, and the kit is checked after each
// load, before the command acts (workflow/spec/engine.md, Kit guard).
const need = (spec) => loadChecked(() => import(spec));
const lib = (name) => need(`../${name}.mjs`);

export async function supervisor(cli) {
  const { sub, rest, flag, option, fail, kit, withBackend, print, errPrint } = cli;
  const [{ repoRoot, primaryRoot, stateDir, configStore, ctx }, { runSupervisorCli }, { preflight: runPreflight }, { defaultProbe }] = await Promise.all([kit(), lib("supervisor-cli"), lib("preflight"), lib("doctor")]);
  const root = repoRoot();
  const dir = stateDir(primaryRoot(root));
  const code = await runSupervisorCli({ sub, rest, root, dir, paseoAgentId: cli.env.PASEO_AGENT_ID || null, env: cli.env, flag, option, fail, ctx, configStore, runPreflight, defaultProbe, print, errPrint, withBackend });
  return typeof code === "number" ? code : 0;
}

const MERGE_EXIT = { merged: 0, "not-ready": 3 };

// The engine's merge for one PR, by hand (workflow/spec/merge.md): the same gate (the maintainer approved the
// head, no Fail verdict on it, green checks) and the same merge and cleanup, with the bot identity.
export async function merge(cli) {
  const { sub, flag, fail, kit, withBackend, print } = cli;
  if (!/^\d+$/.test(sub || "")) fail("merge <pr> [--paseo] [--json]");
  const [{ ctx, primaryRoot, stateDir, configStore }, { cliEngine }, { botGh }, { describeMerge, mergeNow }] = await Promise.all([kit(), lib("engine/cli"), lib("engine/publisher"), lib("engine/merge")]);
  const { config, gh } = ctx();
  const dir = stateDir(primaryRoot(config.root));
  const r = await withBackend({ enabled: flag("--paseo") }, async (backend) => {
    const engine = cliEngine(config, gh, dir, { store: configStore(config.root), refresh: false, backend });
    return mergeNow(engine, Number(sub), { gh: await botGh(config), read: gh });
  });
  if (flag("--json")) print(JSON.stringify(r, null, 2));
  else print(describeMerge(r));
  return Object.hasOwn(MERGE_EXIT, r.state) ? MERGE_EXIT[r.state] : 1;
}

// An agent's start on a stalled implementer: nothing is queued, the exit code is 1.
function stalledStart({ st, issue, state, openDecisions, json, print }) {
  const card = openDecisions(state).find((d) => d.kind === "stalled" && d.ref?.issue === issue) ?? null;
  if (json) print(JSON.stringify({ added: false, stalled: { reason: st.reason, decision: card?.id ?? null } }, null, 2));
  else {
    const next = card ? `answer the open stalled card: apm-flow decide ${card.id} retry` : "the engine opens a fresh stalled card on its next tick; answer it with retry or fresh";
    print(`#${issue} is stalled (${st.reason}); nothing was queued. ${next}`);
  }
  return 1;
}

// An agent's start with a provider that differs from a bound implementer's pin: nothing is queued, exit 1.
function pinnedStart({ issue, from, to, json, print }) {
  const cmd = `apm-flow engine handoff --issue ${issue} --to ${to}`;
  if (json) print(JSON.stringify({ added: false, pinned: { issue, from, to, command: cmd } }, null, 2));
  else print(`#${issue} is pinned to ${from}; nothing was queued. Ask the maintainer to move it: ${cmd}`);
  return 1;
}

const REPIN_REFUSALS = ["PAUSED", "ACTIVE_TURN", "NOT_STUCK", "DELIVERING", "BAD_PROVIDER"];

// A maintainer's start on a bound implementer: re-pins when `--provider` differs from the pin and every guard passes.
// { repinned } (null when the pin stays) or { refused: { code, reason } } with nothing changed.
function maintainerRepin({ boundStart, repinForStart }, { dir, state, config, store, job, by }) {
  const bound = boundStart(state, job, { config, store });
  if (bound.action === "refuse") return { refused: { code: bound.code, reason: bound.reason } };
  if (bound.action !== "repin") return { repinned: null };
  try {
    return { repinned: repinForStart({ dir, state, config, store, now: () => Date.now() }, job.issue, job.provider, { by, model: job.model, effort: job.effort, pr: job.pr }) };
  } catch (e) {
    if (!REPIN_REFUSALS.includes(e.code)) throw e;
    return { refused: { code: e.code, reason: e.message } };
  }
}

function printQueued({ queued, job, repinned, lifted, describeJob, json, print }) {
  if (json) return print(JSON.stringify(repinned ? { ...queued, repinned: { issue: repinned.issue, from: repinned.from, to: repinned.to } } : queued, null, 2));
  const prefix = repinned ? `re-pinned #${repinned.issue} from ${repinned.from} to ${repinned.to}; ` : "";
  return print(queued.added
    ? `${prefix}queued ${describeJob(job)}; the engine admits and starts it on its next tick (apm-flow engine status)${lifted ? `; the start lifts the stall on #${job.issue}` : ""}`
    : `${prefix}already queued: ${describeJob(job)}`);
}

function checkAgentStart({ force, provider, model, allowed, sub, fail }) {
  if (force) fail("--force is maintainer-only and cannot be used from an agent session");
  if (provider && !allowed.includes(provider)) fail(`provider "${provider}" is not allowed for role ${sub} in the active profile`);
  if (model) fail("--model override is maintainer-only from an agent session");
}

function differsFromPin(binding, job) {
  return Boolean(binding && !binding.split && binding.provider && job.provider && job.provider !== binding.provider);
}

function refusedStart({ code, reason, json, print }) {
  if (json) print(JSON.stringify({ added: false, refused: { code, reason } }, null, 2));
  else print(reason);
  return 1;
}

export async function start(cli) {
  const { sub, arg, flag, option, fail, kit, print } = cli;
  const [{ ctx, primaryRoot, stateDir, configStore }, { EFFORT_LEVELS }, { roleProviders }, { describeJob, queueStart, START_ROLES, startJob }, { readSnapshot }, { filesState }, { readBinding }, { boundStart, repinForStart }, { openDecisions }] = await Promise.all([kit(), lib("protocol"), lib("providers"), lib("engine/launcher"), lib("engine/snapshot"), lib("engine/cli"), lib("engine/implementers"), lib("engine/control"), lib("engine/decisions")]);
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
    const agentId = cli.env.PASEO_AGENT_ID;
    const fromAgent = Boolean(agentId);
    // Read before the agent-session check.
    const provider = option("--provider", null), model = option("--model", null), force = flag("--force");
    if (fromAgent) checkAgentStart({ force, provider, model, allowed: roleProviders(config, sub), sub, fail });
    const by = fromAgent ? `agent:${agentId.slice(0, 8)}` : option("--by", os.userInfo().username);
    const job = startJob({
      role: sub, target: arg(2) ?? null, issue: num("--issue"), pr: num("--pr"), phase: option("--phase", null),
      provider, model, effort, force,
      // An agent's start is the agent's own: its cause names the session, so it never lifts a stall.
      by,
      snapshot: readSnapshot(dir),
    });
    const state = filesState(dir);
    const store = configStore(config.root);
    const binding = sub === "implementer" && job.issue ? readBinding(state, job.issue) : null;
    // An agent session cannot re-pin a bound implementer: queue nothing and name the handoff command.
    if (fromAgent && differsFromPin(binding, job)) {
      return pinnedStart({ issue: job.issue, from: binding.provider, to: job.provider, json: flag("--json"), print });
    }
    // A stalled implementer: an agent's start lifts nothing (dispatchTurns skips the binding), so it queues nothing and
    // names the card that can. A maintainer's start lifts the stall (postEvent).
    const st = binding?.stall ?? null;
    if (st && fromAgent) return stalledStart({ st, issue: job.issue, state, openDecisions, json: flag("--json"), print });
    let repinned = null;
    if (!fromAgent) {
      const res = maintainerRepin({ boundStart, repinForStart }, { dir, state, config, store, job, by });
      if (res.refused) return refusedStart({ ...res.refused, json: flag("--json"), print });
      repinned = res.repinned;
    }
    return printQueued({ queued: queueStart(dir, job), job, repinned, lifted: Boolean(st), describeJob, json: flag("--json"), print });
  } catch (e) {
    if (e.code === "USAGE") fail(`${e.message}\n${usageLine}`);
    throw e;
  }
}

// The maintainer's instruction to the implementer bound to an issue (workflow/lib/engine/relay.mjs).
export async function say(cli) {
  const { sub, option, positional, fail, kit, print } = cli;
  const [{ ctx, primaryRoot, stateDir, repoRoot }, { sayCommand: relaySay }, { filesState }, { botGh }, { readSnapshot }, sessionLock, ident] = await Promise.all([kit(), lib("engine/relay"), lib("engine/cli"), lib("engine/publisher"), lib("engine/snapshot"), lib("supervisor-session"), lib("identity")]);
  const { config } = ctx();
  const dir = stateDir(primaryRoot(config.root));
  const label = option("--by", null);
  const words = positional(2);
  if (!/^#?\d+$/.test(sub || "") || !words.length) fail("say <issue|pr> <text> [--by <label>]");
  const loginOf = () => ident.resolveGhLogin({ cwd: repoRoot() });
  const r = await relaySay(filesState(dir), { config, target: Number(sub.replace("#", "")), text: words.join(" "), label, claim: sessionLock.readSession(dir), snapshot: readSnapshot(dir), loginOf, botGh });
  if (!r.ok) fail(r.message);
  return print(r.message);
}

export async function status(cli) {
  const { flag, kit, print } = cli;
  const [{ ctx, stateDir, repoSlug, configStore }, { freshSnapshot, snapshotAge, snapshotGh }, { listIndexedRuns, ACTIVE_STATES }, { readQueue, readHealth, engineAlerts }, { queuedList, stateOf, listWaits, attentionRuns, dispatchStatus, formatStatusSections, recentPromotions }, { formatSummary, needsUser, scan, summarize }, { readMergeQueue, queueView, formatMergeQueue }, { listBindings }, { readReview }, { pausedWork }, engineDecisions, { runtimeGates }, { hostThrottle }] = await Promise.all([kit(), lib("engine/snapshot"), lib("engine/runs"), lib("engine/tick"), lib("engine/cli"), lib("status"), lib("engine/merge-queue"), lib("engine/implementers"), lib("engine/reviews"), lib("config/runtime"), lib("engine/decisions"), lib("engine/admit"), lib("engine/host-load")]);
  const { config, gh: liveGh } = ctx();
  const fast = flag("--fast");
  const dir = stateDir(config.root);
  const state = stateOf(dir);
  const store = configStore(config.root);
  // The engine's snapshot while it is fresh (engine/snapshot.mjs): one GraphQL read instead of a scan per item.
  const snap = freshSnapshot(dir, { repo: repoSlug(config.root) });
  const gh = snap ? snapshotGh(liveGh, snap) : liveGh;
  const runs = listIndexedRuns(state);
  const bindings = listBindings(state);
  const rawQueued = readQueue(dir);
  const queued = queuedList(dir);
  const supervisorMode = engineDecisions.configuredSupervisorMode(() => config, dir);
  const openDecisions = engineDecisions.showDecisions(engineDecisions.openDecisions(state), supervisorMode);
  const sum = summarize(scan(config, gh, { withUnanswered: !fast }), { queue: readMergeQueue(state), runs, queued: rawQueued, bindings, reviews: (pr) => readReview(state, pr) ?? null, paused: pausedWork(store), decisions: openDecisions, waits: listWaits(dir, state, { runs, bindings }), supervisorMode, engineAlerts: engineAlerts(readHealth(dir)) });
  // Runs come from the run registry only (engine/runs.mjs): live runs, and runs lost, failed or ended without a
  // report. Pauses and holds come from the runtime layer; decisions from the engine.
  const live = runs.filter((r) => ACTIVE_STATES.includes(r.state) || r.state === "suspended");
  const attention = attentionRuns(runs);
  const gates = runtimeGates(store);
  const { off, dispatchLine } = dispatchStatus(store, gates, live);
  // The host start budget (engine/host-load.mjs) holds new work like a pause, and clears by itself. A dispatch-wide
  // pause already holds all new work, so the budget line shows only without one (as the board's chips do).
  const throttle = gates.paused.all || gates.paused.noNew ? null : hostThrottle(state, Date.now());
  const pauses = [...(dispatchLine ? [dispatchLine] : []), ...(throttle ? [`${throttle.reason} (${throttle.left} left)`] : []), ...Object.entries(gates.paused.providers).map(([p, why]) => `${p}: ${why}`)];
  const promotions = recentPromotions(dir);
  const { driftText, liveText, runsText, queuedText, pausedText, stoppedText, heldText, promotedText } = formatStatusSections({ dir, live, attention, queued, pauses, stoppedRuns: off.stopped || [], held: gates.held, promotions });
  const mergeQueue = queueView(state);
  const snapText = snap ? `\nSnapshot     ${Math.round(snapshotAge(snap) / 1000)}s old (apm-flow engine tick refreshes it)` : "";
  // `decisions` in --json is the full open records on purpose, over the summary's short cards.
  print(flag("--json") ? JSON.stringify({ ...sum, runs: live, attention, queued, off, paused: gates.paused, hostThrottle: throttle, held: gates.held, decisions: openDecisions, promotions, snapshot: snap ? { at: snap.at } : null, mergeQueue, needsUser: needsUser(sum) }, null, 2) : `${formatSummary(sum)}${snapText}${driftText}${liveText}${runsText}${queuedText}${pausedText}${stoppedText}${heldText}${mergeQueue ? `\n\n${formatMergeQueue(mergeQueue)}` : ""}${promotedText}`);
  return needsUser(sum) ? 1 : 0;
}

export async function pool(cli) {
  const { kit, print } = cli;
  const [{ ctx, configStore, stateDir, primaryRoot }, { pool: listPool }, { runtimeGates }, { backlogBudget, readUsage, readUsageHistory }, { listRuns }] = await Promise.all([kit(), lib("ops"), lib("engine/admit"), lib("engine/quota"), lib("engine/runs")]);
  const { config, gh } = ctx();
  const dir = stateDir(primaryRoot(config.root));
  const gates = runtimeGates(configStore(config.root));
  const { items, notes } = listPool(config, gh, backlogBudget(config, readUsage(dir), Date.now(), { pausedProviders: gates.paused.providers, runs: listRuns(dir), history: () => readUsageHistory(dir) }));
  return [...items, ...notes].forEach((l) => print(l));
}

export async function promote(cli) {
  const { sub, option, fail, kit, print } = cli;
  const [{ ctx }, { promote: promoteIssue }, { resolveProvider }] = await Promise.all([kit(), lib("ops"), lib("providers")]);
  const { config, gh } = ctx();
  if (!/^\d+$/.test(sub || "")) fail("promote <issue> [--provider <name>]");
  const prefix = config.agentPrefix ? `${resolveProvider(config, option("--provider", config.dispatch.provider)).prefix} ` : "";
  const c = promoteIssue(config, gh, Number(sub), prefix);
  return print(`#${sub} Backlog -> Ready (${c.why})`);
}

// A runtime hold entry (workflow/spec/config.md): the engine's admission refuses work on that issue or PR.
export async function hold(cli) {
  const { cmd, sub, flag, option, arg, emit, kit, timing } = cli;
  const [{ v2ctx, byLogin }, v2] = await Promise.all([kit(), lib("config/commands")]);
  const { store, root } = v2ctx();
  if (sub === "ls" || sub === "list") return emit(cmd, () => v2.runtimeList(store, { json: flag("--json"), kind: "hold" }));
  const by = byLogin(root);
  if (sub === "release") return emit(cmd, () => v2.unhold(store, arg(2), { by }));
  return emit(cmd, () => v2.hold(store, sub, { ...timing(), reason: option("--reason"), by }));
}

export async function work(cli) {
  const { cmd, sub, flag, option, arg, fail, emit, kit, withBackend, print, errPrint } = cli;
  const [{ v2ctx, byLogin, ctx, stateDir, primaryRoot, repoRoot, configStore }, { handbackCli }, { workCommand: runWork }, { cliEngine }, ident] = await Promise.all([kit(), lib("engine/handback-check"), lib("engine/work"), lib("engine/cli"), lib("identity")]);
  const { store, root } = v2ctx();
  return sub === "handback" ? handbackCli({ target: arg(2), flag, option, fail, ctx, dirOf: (config) => stateDir(primaryRoot(config.root)), env: cli.env, login: () => ident.resolveGhLogin({ cwd: repoRoot() }), withBackend, print, errPrint, makeEngine: (backend, config, gh, dir) => cliEngine(config, gh, dir, { store: configStore(config.root), refresh: false, backend }) }) : emit(cmd, () => runWork(store, stateDir(primaryRoot(root)), { sub, issue: arg(2), by: byLogin(root), reason: option("--reason"), waitFor: option("--wait-for") }));
}

export async function verdict(cli) {
  const { sub, fail, kit, print } = cli;
  const [{ ctx }, { describeVerdict, sweepVerdicts, syncVerdict }] = await Promise.all([kit(), lib("verdict")]);
  const { gh, config } = ctx();
  if (sub === undefined) {
    // Every open PR that carries a verdict label (what the dispatcher does at the start of each run).
    const all = sweepVerdicts(gh, config);
    for (const r of all) print(r.error ? `PR #${r.pr}: not synced: ${r.error}` : describeVerdict(r.pr, r.result ?? { verdict: null, label: null }));
    if (!all.length) print("no open PR carries a verdict label");
    return all.some((r) => r.error) ? 1 : 0;
  }
  if (!/^\d+$/.test(sub)) fail("verdict [<pr>]");
  const r = syncVerdict(gh, config, Number(sub));
  return print(r ? describeVerdict(Number(sub), r) : `PR #${sub}: skipped (not open, or no verdict labels listed in labels)`);
}

export async function admit(cli) {
  const { flag, option, fail, kit, print } = cli;
  const [{ ctx, stateDir, primaryRoot, configStore }, { admit: admitJob, formatAdmit, gatherAdmitContext }, { boundStart }, { filesState }, { RUN_ROLES }, { EFFORT_LEVELS }, { recoveryProviderStatus }, { skillsDrift }, { hostThrottle }] = await Promise.all([kit(), lib("engine/admit"), lib("engine/control"), lib("engine/cli"), lib("engine/runs"), lib("protocol"), lib("engine/recovery"), lib("doctor"), lib("engine/host-load")]);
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
  const rawJob = {
    role, issue: num("--issue"), pr: num("--pr"), phase: option("--phase", undefined), provider: option("--provider", null), model: option("--model", null),
    effort, force: flag("--force"), continuation: flag("--continue"),
    // --start: the job as a person's `apm-flow start` (the host start budget does not limit it), not as the engine's.
    ...(flag("--start") ? { cause: `start@${new Date().toISOString()}` } : {}),
  };
  const dir = stateDir(primaryRoot(config.root));
  const store = configStore(config.root);
  const state = filesState(dir);
  const bound = boundStart(state, rawJob, { config, store });
  // An agent session's start never re-pins (pinnedStart), so its admit refuses the re-pin the same way.
  let reason = bound.action === "refuse" ? bound.reason : null;
  if (bound.action === "repin" && cli.env.PASEO_AGENT_ID) reason = `#${rawJob.issue} is pinned to ${bound.from}; an agent session cannot move it. Ask the maintainer: apm-flow engine handoff --issue ${rawJob.issue} --to ${bound.to}`;
  if (reason) {
    const d = {
      ok: false, provider: null, model: null, thinking: null, permission: null,
      reasons: [reason], reasonFacts: [null], selfClearing: false,
      notes: [], paseo: null, job: rawJob,
    };
    print(flag("--json") ? JSON.stringify(d, null, 2) : formatAdmit(d));
    return 3;
  }
  const job = bound.job;
  // Quota from the engine's cached Paseo usage report, as the engine's own admission reads it.
  const gates = gatherAdmitContext(config, dir, { store, gh, job, providerStatus: recoveryProviderStatus({ config, dir }), skillsDrift: skillsDrift(config, config.root) });
  // A re-pinning start cancels suspended implementer runs of the issue before the next turn runs.
  if (bound.action === "repin") {
    const cancelled = new Set(gates.runs.filter((r) => r.state === "suspended" && r.role === "implementer" && r.ref?.issue === job.issue).map((r) => r.run));
    if (cancelled.size) gates.activeRuns = gates.activeRuns.filter((r) => !cancelled.has(r.run));
  }
  // The host start budget as the engine host wrote it for its last tick (engine/host-load.mjs): null when it wrote none.
  gates.hostStarts = hostThrottle(dir, Date.now());
  const d = admitJob(job, gates);
  if (bound.action === "repin") {
    d.notes = [...(d.notes ?? []), `start re-pins #${job.issue} from ${bound.from} to ${bound.to}`];
    d.repin = { issue: job.issue, from: bound.from, to: bound.to };
  }
  print(flag("--json") ? JSON.stringify(d, null, 2) : formatAdmit(d));
  return d.ok ? 0 : 3;
}

// decide list: the open decisions, or every decision with --all (and the event range with --all --range --json).
function listDecisions(cli, { stateOf, formatDecisions, engineDecisions }, dir) {
  const { flag, print } = cli;
  const all = flag("--all");
  if (!flag("--json")) return print(formatDecisions(dir, { all }));
  if (!all) return print(JSON.stringify(engineDecisions.openDecisions(dir), null, 2));
  return print(JSON.stringify(flag("--range") ? { range: stateOf(dir).range(), decisions: engineDecisions.allDecisions(dir) } : engineDecisions.allDecisions(dir), null, 2));
}

function recommendDecision(cli, { engineDecisions, ctx }, { dir, by, fromAgent }) {
  const { option, positional, fail, print } = cli;
  const [id, choice] = positional(2);
  const why = option("--why", null);
  if (!id || !choice || !why) fail("decide recommend <id> <option> --why <text>");
  try {
    const d = engineDecisions.recommend(dir, id, choice, { why, by, supervisorMode: fromAgent ? engineDecisions.configuredSupervisorMode(() => ctx().config, dir) : "autopilot" });
    return print(`${d.id}: recommended ${d.recommendation.option}; ${d.maintainerOnly ? "the maintainer confirms it" : "answer it with apm-flow decide"}`);
  } catch (e) {
    if (["NO_DECISION", "ANSWERED", "BAD_OPTION", "NO_WHY", "SUPERVISOR_MODE"].includes(e.code)) fail(e.message);
    throw e;
  }
}

function answerDecision(cli, { engineDecisions, ctx, ignore }, { dir, by, fromAgent }) {
  const { option, positional, fail, print } = cli;
  const note = option("--note", null);
  const [id, choice] = positional(1);
  if (!id || !choice) fail("decide <id> <option> [--pattern <pattern>] [--note <text>] [--on <signal>[:<number>]] | decide recommend <id> <option> --why <text> | decide list [--all] [--json]");
  let maintainers = [];
  try {
    maintainers = ctx().config?.maintainers ?? [];
  } catch (e) {
    ignore("no readable config: no one is a maintainer, so maintainer-only answers are refused", e);
  }
  try {
    const d = engineDecisions.decide(dir, id, choice, { pattern: option("--pattern", undefined), note, by, fromAgent, on: option("--on", null), supervisorMode: engineDecisions.configuredSupervisorMode(() => ctx().config, dir), maintainers });
    return print(`${d.id}: ${d.answer.option}${d.answer.on ? ` until ${d.answer.on.signal}${d.answer.on.target ? ` #${d.answer.on.target}` : ""}` : ""}${d.answer.note ? ` (${d.answer.note})` : ""}; the engine applies it on its next tick`);
  } catch (e) {
    if (["NO_DECISION", "ANSWERED", "BAD_OPTION", "MAINTAINER_ONLY", "NOTE_REQUIRED", "BAD_ON", "SUPERVISOR_MODE", "PRIVATE_NOTE", "BAD_PATTERN"].includes(e.code)) fail(e.message);
    throw e;
  }
}

export async function decide(cli) {
  const { sub, flag, positional, fail, emit, kit } = cli;
  const [{ ctx, stateDir, primaryRoot, repoRoot, ignore }, { stateOf, formatDecisions }, { showDecision }, engineDecisions, ident] = await Promise.all([kit(), lib("engine/cli"), lib("engine/reads"), lib("engine/decisions"), lib("identity")]);
  const dir = stateDir(primaryRoot(repoRoot()));
  if (["list", "show", "recommend"].includes(sub) && cli.option("--pattern", undefined) !== undefined) {
    fail("--pattern requires an Allow answer on a rule-gap card.");
  }
  if (sub === "list") return listDecisions(cli, { stateOf, formatDecisions, engineDecisions }, dir);
  if (sub === "show") return emit("decide show", () => showDecision(dir, positional(2)[0], flag("--json")));
  const { env } = cli;
  const fromAgent = ident.hasAgentMarkers(env);
  // Who answered: an agent session (the supervisor), else the login gh is signed in as. --by is accepted for
  // old callers (the board) but never says who answered: only gh does.
  const role = env.APM_ROLE;
  if (fromAgent && role && role !== "supervisor") fail(`decisions are answered by the supervisor or a maintainer, not by a session with role ${role}`);
  const by = fromAgent ? `${role || env.PASEO_AGENT_ID ? "supervisor" : "agent"}:${(env.PASEO_AGENT_ID || "session").slice(0, 8)}` : ident.resolveGhLogin({ cwd: repoRoot() });
  if (sub === "recommend") return recommendDecision(cli, { engineDecisions, ctx }, { dir, by, fromAgent });
  return answerDecision(cli, { engineDecisions, ctx, ignore }, { dir, by, fromAgent });
}
