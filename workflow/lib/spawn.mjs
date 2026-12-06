// `apm-flow spawn`: the overseer starts one worker (an implementer or lander phase of an issue) from the shell, the
// same way `apm-flow dispatch` would run it, but detached: the run outlives the overseer's shell call, writes to a log
// in the state directory, and is recorded in agents.md with its pid. `apm-flow watch` wakes the overseer when that
// process ends, and `apm-flow status` lists it, so a worker that died is never shown as running.
// For providers whose overseer can start background subagents itself, those stay the first choice.
import { spawn as spawnProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { agentArgs, agentRole, ensureWorktree, jobModel, prompt, workerEnv } from "./dispatch.mjs";
import { primaryRoot } from "./config.mjs";
import { describeLock, fleetHold } from "./mergelock.mjs";
import { currentClaim } from "./overseer.mjs";
import { describeSize, effortFromModel, modelChoice, STATES, usesEffortPlaceholder } from "./protocol.mjs";
import { resolveProvider } from "./providers.mjs";
import { recordLine } from "./report.mjs";
import { stateDir } from "./state.mjs";
import { evaluateQuotaGate, providerQuotaStatus, selectProvider } from "./watch.mjs";

export const SPAWN_PHASES = ["implement", "revise", "land"];

// Checks the request and returns the job, or throws with the usage problem.
export function spawnJob({ issue, pr, phase }) {
  if (!SPAWN_PHASES.includes(phase)) throw new Error(`--phase is one of ${SPAWN_PHASES.join(", ")}`);
  if (!(issue > 0)) throw new Error("--issue <n> is required (a PR without an issue lands through apm-flow dispatch)");
  if (phase !== "implement" && !(pr > 0)) throw new Error(`--pr <n> is required for the ${phase} phase`);
  return { phase, issue, pr: pr > 0 ? pr : null };
}

// The brief the overseer adds (maintainer remarks, repository rules), after the fixed prompt.
export const withBrief = (text, brief) => (brief && brief.trim() ? `${text}\n\nBrief from the overseer:\n${brief.trim()}` : text);

// Starts the process detached (its own session, like setsid) with output to logFile; resolves with its pid once it
// has started, or rejects when it could not (e.g. the provider's CLI is not installed).
export function startDetached(args, { cwd, env, logFile }) {
  const out = fs.openSync(logFile, "a");
  return new Promise((resolve, reject) => {
    const child = spawnProcess(args[0], args.slice(1), { cwd, env, detached: true, stdio: ["ignore", out, out] });
    child.once("spawn", () => {
      fs.closeSync(out);
      child.unref();
      resolve(child.pid);
    });
    child.once("error", (e) => {
      fs.closeSync(out);
      reject(new Error(`${args[0]} failed to start: ${e.message}`));
    });
  });
}

// { ref, role, id, provider, pid, logFile, cwd, parse } or throws. deps are replaced in tests.
export async function spawnWorker(config, gh, opts, deps = {}) {
  const { id: overseerId, provider: providerName, model, effort, brief = "", dryRun = false, force = false, editLedger } = opts;
  const root = primaryRoot(config.root);
  const dir = stateDir(root);
  const claim = (deps.currentClaim || currentClaim)(dir);
  if (!overseerId || claim?.id !== overseerId) {
    const e = new Error(`overseer ${overseerId || "(none)"} does not hold the claim (${claim ? `overseer ${claim.id} does` : "no overseer is online"}); only the overseer spawns workers.`);
    e.code = "NOT_CLAIM";
    throw e;
  }
  const held = (deps.fleetHold || fleetHold)(dir);
  if (held) {
    const e = new Error(`not started: ${describeLock(held)}. Wait until \`apm-flow merge-lock status\` shows no fleet hold, then spawn again.`);
    e.code = "HELD";
    throw e;
  }
  const job = spawnJob(opts);
  const role = agentRole(job);
  const startWork = job.phase === "implement" && !job.pr && !opts.continuation;
  let picked = null;
  let name = providerName;
  if (!name) {
    // --force ignores quota thresholds and cooldowns, the same as `apm-flow dispatch --force`.
    picked = selectProvider(config, dir, role, { ignoreQuota: force, ignoreCooldowns: force, startWork });
    if (!picked.provider && job.phase === "land" && !force) {
      const soft = selectProvider(config, dir, role, { ignoreQuota: true, ignoreCooldowns: false });
      if (soft.provider) picked = soft;
    }
    if (!picked.provider) {
      if (!dryRun) evaluateQuotaGate(config, dir, role, { writePaused: true });
      const e = new Error(`cannot spawn ${role}: ${picked.reason}. Wait for reset, run \`apm-flow quota resume\`, pass \`--provider <name>\`, or pass \`--force\` to ignore quota and cooldowns.`);
      e.code = "QUOTA_EXHAUSTED";
      throw e;
    }
    name = picked.provider;
  }
  const provider = resolveProvider(config, name);
  const providerTarget = provider.target || provider.name;
  // A provider named with --provider is held to the same quota and cooldown checks, and never swapped for another:
  // unavailable, it is an error that says why (landing ignores only the soft quota threshold, as in dispatch).
  if (providerName && !force) {
    const st = providerQuotaStatus(config, dir, providerTarget, { ignoreQuota: job.phase === "land", probe: !dryRun, startWork });
    if (!st.available) {
      const e = new Error(`cannot spawn ${role} on ${providerTarget}: ${st.detail}. Not switching to another provider. Wait for reset, run \`apm-flow quota resume --provider ${providerTarget}\`, pick another with \`--provider\`, omit \`--provider\` to choose automatically, or pass \`--force\` to ignore quota and cooldowns.`);
      e.code = "QUOTA_EXHAUSTED";
      throw e;
    }
  }
  if (job.phase === "land") {
    const view = gh.json("pr", "view", String(job.pr), "--json", "headRefOid");
    if (view?.headRefOid) job.headSha = view.headRefOid;
  }
  const issue = gh.json("api", `repos/{owner}/{repo}/issues/${job.issue}`);
  // Where the issue's size came from (a label, or the default for unsized work), so an unlabeled issue shows.
  const choice = modelChoice(issue || {}, provider, config.labels, effort ?? "");
  job.model = model ?? jobModel(job, issue, provider, config.labels);
  job.effort = model && !effort && !usesEffortPlaceholder(provider.command) ? effortFromModel(model) : choice.effort;
  const size = model ? `model given; ${describeSize(choice)}` : describeSize(choice);
  const cwd = dryRun ? path.join(root, config.worktreeDir, `issue-${job.issue}`) : (deps.ensureWorktree || ensureWorktree)(config, root, job.issue);
  // The run id correlates this run's report with this run (report.md): in the prompt, the worker's environment and agents.md.
  const run = crypto.randomBytes(6).toString("hex");
  const args = agentArgs(config, root, provider, job, cwd, withBrief(prompt(job, config, cwd, { spawned: true, run }), brief));
  const agent = crypto.randomBytes(4).toString("hex");
  const ref = `#${job.issue}`;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logFile = path.join(dir, "logs", `spawn-issue-${job.issue}-${job.phase}-${agent}-${stamp}.log`);
  const parse = `apm-flow report parse --issue ${job.issue} --record --role ${role} --agent ${agent} --provider ${providerTarget} --run ${run}`;
  const result = {
    ref, role, id: agent, run, provider: providerTarget, fallback: Boolean(picked?.fallback), fallbackReason: picked?.fallback ? picked.reason : null,
    model: job.model || "(default)", effort: job.effort || "(default)", size, sizeFrom: choice.sizeFrom, logFile, cwd, parse, args,
  };
  if (dryRun) return { ...result, pid: null };
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const pid = await (deps.startDetached || startDetached)(args, { cwd, env: workerEnv(config.identity === "app"), logFile });
  editLedger((old) => ({ text: recordLine(old, { ref, role, status: "running", next: "report", id: agent, provider: providerTarget, run, pid }) }));
  // The same states dispatch sets: the issue is Working, and a revise takes its PR off the maintainer's review list.
  gh.setState(job.issue, STATES, "Working");
  if (job.phase === "revise") gh.setState(job.pr, STATES, "Working");
  return { ...result, pid };
}
