// `npm run eva:intake -- --repo <owner/repo>`: publishes the eligible proposals of one granted repository with the simulated
// publisher, under finite limits (workflow/spec/report.md, "Intake command"). The first step is the gate. With no grant the
// command prints the reason and stops: it reads no input, loads no experiment module and makes no file. This file imports only
// Node built-ins and the gate. The experiment modules and the supervisor mode module load through import() after a yes.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { experimentGrant } from "../../workflow/lib/eva-gate.mjs";

const USAGE =
  "usage: eva:intake --repo <owner/repo> [--report <file>] [--open-work <file>] [--decisions <file>] [--lineage <file>] [--revision <sha>] [--max-issues <n>] [--max-issues-per-day <n>] [--min-interval-ms <n>] [--max-attempts <n>] [--live] [--prune-only]";
const VALUE_FLAGS = { "--repo": "repo", "--report": "report", "--open-work": "openWork", "--decisions": "decisions", "--lineage": "lineage", "--revision": "revision" };
const LIMIT_FLAGS = { "--max-issues": "maxPerInvocation", "--max-issues-per-day": "maxPerDay", "--min-interval-ms": "minIntervalMs", "--max-attempts": "maxAttempts" };
const DEFAULT_REPORT = path.join(".apm", "eva", "report.json");
// The grants that the command needs: it publishes under issueIntake and reads the replay result and the case store of replay.
const CAPABILITIES = ["issueIntake", "replay"];

function parseArgs(argv) {
  const opts = { pruneOnly: false, live: false, limits: {} };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--prune-only") opts.pruneOnly = true;
    else if (argv[i] === "--live") opts.live = true;
    else if (VALUE_FLAGS[argv[i]] && argv[i + 1] != null) opts[VALUE_FLAGS[argv[i]]] = argv[++i];
    else if (LIMIT_FLAGS[argv[i]] && argv[i + 1] != null) {
      const value = argv[i + 1];
      opts.limits[LIMIT_FLAGS[argv[i++]]] = /^\d+$/.test(value) ? Number(value) : NaN;
    } else throw new Error(USAGE);
  }
  if (!opts.repo) throw new Error(`--repo is required. ${USAGE}`);
  return opts;
}

// A sleep that the abort signal ends early: it rejects with the abort reason.
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const importModules = async () => {
  const [journal, limits, store, replay, check, mode] = await Promise.all([
    import("./experiments/intake-journal.mjs"),
    import("./experiments/intake-limits.mjs"),
    import("./experiments/case-store.mjs"),
    import("./experiments/replay.mjs"),
    import("./experiments/intake.mjs"),
    import("../../workflow/lib/supervisor-mode.mjs"),
  ]);
  return { journal, limits, store, replay, check, mode };
};

// Only a live run loads these, after the gate and the mode check: the live publisher module, and the names of the two labels from
// the repository config. A label that the config does not hold gives a name of null, and the run refuses before any write.
const importLive = () => import("./experiments/intake-publish.mjs");
// The labels come from the config of the checkout at `cwd`. That checkout must be the repository of --repo: another repository can
// use other label names, and gh would refuse the create after the intent was saved.
export const readLabels = async (cwd, slug) => {
  const config = await import("../../workflow/lib/config.mjs");
  const { repoSlug } = await import("../../workflow/lib/state.mjs");
  const root = config.repoRoot(cwd);
  const { sameName } = await import("../../shared/helpers.mjs");
  // GitHub names are not case sensitive.
  if (!sameName(repoSlug(root), slug)) throw new Error(`a live run must start in a checkout of ${slug}: the labels come from its config`);
  const cfg = config.loadConfig(root);
  return {
    priority: config.groupOf(cfg, "priority").find((n) => /(^|:)P3$/.test(n)) ?? null,
    triage: config.groupOf(cfg, "state").find((n) => n === "Triage") ?? null,
  };
};

// Every effect of the command. A test replaces them, so it can count them and needs no real time.
// `gh` is the runner of the live publisher. Null gives the module's own runner, which runs the gh CLI.
const DEFAULT_DEPS = {
  env: process.env,
  clock: Date.now,
  sleep: abortableSleep,
  signal: null,
  cwd: process.cwd(),
  load: importModules,
  loadLive: importLive,
  labels: readLabels,
  gh: null,
  readFile: (file) => fs.readFileSync(file, "utf8"),
  revision: (cwd) => execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(),
  out: process.stdout,
  err: process.stderr,
};

// The first SIGINT, SIGTERM or SIGHUP aborts the run: the publisher call stops and the command releases the lock.
// A second signal exits with 130. Without --live the command starts no child process, except one `git rev-parse HEAD` when --revision is not given. A --live run also starts gh for each lookup page and each create.
export function handleSignals({ proc, ctl, exit }) {
  let signals = 0;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    proc.on(sig, () => {
      if (++signals === 1) return ctl.abort(new Error(`cancelled (${sig})`));
      return exit(130);
    });
  }
}

// The collector result of the Phase 1 report (report.json: { collectors: [{ id, result }] }).
const resultOf = (report, id) => (Array.isArray(report?.collectors) ? report.collectors.find((c) => c?.id === id)?.result : undefined);

function readList(d, file, what) {
  const v = JSON.parse(d.readFile(file));
  if (!Array.isArray(v)) throw new Error(`${what} file must hold a JSON array`);
  return v;
}

// The input of checkIntake, read again on each call, with a fresh `now`. Runs only after the gate said yes.
function gather(d, opts, mods, signal) {
  const report = JSON.parse(d.readFile(opts.report ?? DEFAULT_REPORT));
  const proposals = resultOf(report, "proposals");
  if (!proposals) throw new Error("the report has no proposals result; run eva:report first");
  const entries = mods.store.readStore({ env: d.env, slug: opts.repo, signal });
  return {
    repository: opts.repo,
    proposals,
    replay: mods.replay.readReplay({ env: d.env, slug: opts.repo, signal }),
    cases: entries,
    currentRevision: opts.revision,
    now: d.clock(),
    openWork: opts.openWork ? readList(d, opts.openWork, "open-work") : [],
    decisions: opts.decisions ? readList(d, opts.decisions, "decisions") : [],
    lineage: opts.lineage ? readList(d, opts.lineage, "lineage") : [],
  };
}

// The proposals to publish: the keys with an intent entry first (the run reconciles them by key), then the eligible ones.
// The journal's own entries count as open work and lineage, so a published key is not a candidate again.
function candidatesOf(input, journal, mods) {
  const open = [...input.openWork, ...mods.journal.journalOpenWork(journal)];
  const lineage = [...input.lineage, ...mods.journal.journalLineage(journal)];
  const { eligible, rejections } = mods.check.checkIntake({ ...input, openWork: open, lineage });
  const intents = new Set(journal.entries.filter((e) => e.state === "intent").map((e) => e.key));
  // A key with an intent entry is a candidate, so it is not a rejection. The journal's own entries make it look like open work.
  return {
    candidates: [...input.proposals.proposals.filter((p) => intents.has(p?.key)), ...eligible],
    rejections: rejections.filter((r) => !intents.has(r.key)),
  };
}

// A key on one line: a plain one-line string as it is, an empty key as "(no key)", any other value as JSON.
function keyText(key) {
  if (key === "") return "(no key)";
  return typeof key === "string" && !/[\r\n]/.test(key) ? key : JSON.stringify(key);
}

// One line for each rejected proposal, and after the summary one count line for each reason above 0, in the order of the reasons.
const writeRejections = (d, rejections) => {
  for (const r of rejections) d.out.write(`not eligible ${keyText(r.key)}: ${r.reason}\n`);
};
const writeRejectionCounts = (d, rejections, reasons) => {
  for (const reason of reasons) {
    const n = rejections.filter((r) => r.reason === reason).length;
    if (n > 0) d.out.write(`rejected ${reason}: ${n}\n`);
  }
};

// The publication itself, after the gate, the modules and the limits. `state.lock` is released by the caller.
async function publishRun(d, opts, mods, limits, { ctl, state }) {
  const { signal } = ctl;
  const stateDir = mods.limits.stateFolder({ env: d.env, slug: opts.repo });
  // The mode, read again at each check point. An unset or unreadable record reads as the documented default.
  const modeOf = () => mods.mode.supervisorModeOf(null, stateDir);
  // The checks before each write: the signal, both grants and the supervisor mode. Each throws on a no.
  const guard = () => {
    signal.throwIfAborted();
    for (const capability of CAPABILITIES) {
      const g = experimentGrant({ env: d.env, slug: opts.repo, capability });
      if (!g.allowed) throw new Error(`Eva experiment storage is refused: ${g.reason}`);
    }
    const mode = modeOf();
    if (opts.live) {
      if (mode !== "autopilot") throw new Error(`the supervisor mode is ${mode}: a live run needs autopilot`);
    } else if (mode === "idle") throw new Error("the supervisor mode is idle: intake publishes nothing");
  };
  guard();
  // A live run needs the live module and both label names. Both come after the guard and before the lock and any write.
  let live = null;
  if (opts.live) {
    const labels = await d.labels(d.cwd, opts.repo);
    if (!labels?.priority || !labels?.triage) throw new Error("a live run needs the P3 priority label and the Triage label in the repository config");
    live = { ...(await d.loadLive()), labels };
  }
  const kind = opts.live ? "live" : "simulated";
  const channel = kind;
  // The revision is read once, after the gate, and every recheck uses the same value.
  const run = { ...opts, revision: opts.revision ?? d.revision(d.cwd) };
  state.lock = mods.limits.acquireLock({ env: d.env, slug: opts.repo });
  const reservations = mods.limits.createReservations({ env: d.env, slug: opts.repo, limits, clock: d.clock, signal });
  // A standing pause covers every key. Stop before any slot is reserved, so that a paused run does not use up the day's ledger.
  const standing = mods.journal.readPause({ env: d.env, slug: opts.repo, signal, channel });
  if (standing) {
    d.out.write(`paused at ${standing.key}: ${standing.reason}; published 0 ${kind} issue(s); stopped: paused\n`);
    return 0;
  }
  const journalOf = () => mods.journal.readJournal({ env: d.env, slug: opts.repo, signal, channel });
  const { candidates, rejections } = candidatesOf(gather(d, run, mods, signal), journalOf(), mods);
  writeRejections(d, rejections);
  const inner = live
    ? live.createLivePublisher({ slug: opts.repo, run: d.gh ?? undefined, labels: live.labels })
    : mods.journal.createSimulatedPublisher({ env: d.env, slug: opts.repo });
  // A live create is tried once. A gh that the runner killed on a timeout can still land later, so the journal asks by key once and pauses.
  const maxAttempts = opts.live ? 1 : limits.maxAttempts;
  // One slot for each publishProposal call that reaches create: a call that ends at the recheck, or that finds the issue by key,
  // uses none. `slot` is true once this call has one.
  let slot = false;
  // The third check point. A stop here aborts the run, so the journal does not turn it into a retry or a pause.
  const publisher = {
    findByKey: (key, o) => inner.findByKey(key, o),
    create: async (draft, o) => {
      try {
        guard();
        if (!slot) {
          const limit = reservations.reserve();
          if (limit !== true) throw new Error(`the ${limit} limit is spent`);
          slot = true;
        }
      } catch (e) {
        ctl.abort(e);
        throw e;
      }
      return inner.create(draft, o);
    },
  };
  let published = 0;
  let stopped = null;
  for (const proposal of candidates) {
    const spent = reservations.spent();
    if (spent) {
      stopped = spent;
      break;
    }
    // The pause between two publications. A grant or a mode that changed during the wait stops the run at the guard.
    if (slot) await d.sleep(limits.minIntervalMs, signal);
    guard();
    // `slot` stays true from the last call that made an issue, for the wait above. It is reset after the wait.
    slot = false;
    const r = await mods.journal.publishProposal({
      env: d.env,
      slug: opts.repo,
      proposal,
      publisher,
      recheck: async () => gather(d, run, mods, signal),
      clock: d.clock,
      maxAttempts,
      signal,
      channel,
    });
    if (r.status === "paused") {
      d.out.write(`paused at ${r.key}: ${r.reason}\n`);
      stopped = "paused";
      break;
    }
    if (r.status === "ineligible") {
      d.out.write(`skipped ${r.key}: ${r.reason}\n`);
      continue;
    }
    published++;
    d.out.write(`${r.reused ? "already published" : "published"} ${r.key} as ${kind} issue ${opts.live ? "#" : ""}${r.issue}\n`);
  }
  d.out.write(`published ${published} ${kind} issue(s) of ${candidates.length} candidate(s); stopped: ${stopped ?? "no"}\n`);
  writeRejectionCounts(d, rejections, mods.check.REJECTION_REASONS);
  return 0;
}

// Returns the exit code.
export async function main(argv, deps = {}) {
  const d = { ...DEFAULT_DEPS, ...deps };
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    d.err.write(`${e.message}\n`);
    return 1;
  }
  // The gate is the first step. Nothing is read, imported or written before it says yes.
  for (const capability of CAPABILITIES) {
    const grant = experimentGrant({ env: d.env, slug: opts.repo, capability });
    if (!grant.allowed) {
      d.err.write(`eva:intake is off: ${grant.reason}\n`);
      return 1;
    }
  }
  const state = { lock: null };
  const ctl = new AbortController();
  const onOuter = () => ctl.abort(d.signal.reason);
  if (d.signal?.aborted) ctl.abort(d.signal.reason);
  d.signal?.addEventListener("abort", onOuter, { once: true });
  try {
    const mods = await d.load();
    const limits = mods.limits.resolveLimits(opts.limits);
    if (opts.pruneOnly) {
      const r = mods.limits.pruneIntake({ env: d.env, slug: opts.repo, signal: ctl.signal });
      d.out.write(`pruned ${r.scratch.length} scratch file(s)${r.lock ? " and a stale lock" : ""}\n`);
      return 0;
    }
    return await publishRun(d, opts, mods, limits, { ctl, state });
  } catch (e) {
    d.err.write(`eva:intake stopped: ${e?.message ?? e}\n`);
    return 1;
  } finally {
    d.signal?.removeEventListener("abort", onOuter);
    state.lock?.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const ctl = new AbortController();
  handleSignals({ proc: process, ctl, exit: (code) => process.exit(code) });
  main(process.argv.slice(2), { signal: ctl.signal }).then((code) => process.exit(code));
}
