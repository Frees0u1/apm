// Eva replay library: replays stored replay cases in disposable local clones and sorts each result into an outcome
// (workflow/spec/report.md, "Replay runs"). An experiment module: no command and no engine code imports it. The caller gives the
// process spawn, the clock, the resource meter and the abort signal. Every path comes from experimentDir, and the gate is
// asked again before each clone and before the write.
import { spawn as nodeSpawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { experimentDir } from "../../../workflow/lib/eva-gate.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { ID } from "../snapshot.mjs";
import { atomicWrite, guardWrite } from "../fsutil.mjs";
import { parseCase, serializeCase } from "./cases.mjs";
import { COLLECTOR_ID as FAILURES_ID } from "../failures.mjs";
import { replayable } from "./sources.mjs";

const REPLAY_VERSION = 1;
const REPLAY_KIND = "eva.replay";
export const REPLAY_FILE = "replay.json";
const MAX_ATTEMPTS = 10;
const OUTCOMES = Object.freeze(["detected", "missed", "cleanPass", "falseAlarm", "unstable", "unreplayable"]);

const WORKER = fileURLToPath(new URL("./replay-worker.mjs", import.meta.url));
const MAX_OUTPUT = 8 * 1024 * 1024;
const DEFAULT_GRACE_MS = 2000;

// Asks the gate and the signal. Returns the folder of the capability. Throws the gate's reason on a no, or the abort reason.
function allowed({ env, slug, signal }) {
  signal?.throwIfAborted();
  return experimentDir({ env, slug, capability: "replay" });
}

// The environment of every child: an allowlist, never a copy of process.env, so no credential key reaches a child.
export function childEnv(home, parent = process.env) {
  const env = { HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const key of ["PATH", "LANG", "TZ"]) if (typeof parent[key] === "string") env[key] = parent[key];
  return env;
}

const POSIX = process.platform !== "win32";

// Sends a signal to one child of the run. On POSIX the child leads its own process group (it was started with `detached`),
// so the signal reaches its grandchildren too, such as the git process of the detector. A fake child has no pid: the signal
// goes to the child object.
function signalChild(child, sig) {
  try {
    if (POSIX && Number.isInteger(child.pid)) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch (e) {
    // ESRCH: the group is already gone.
    if (e?.code !== "ESRCH") child.kill(sig);
  }
}

// Runs one child and resolves { code, stdout }. The child is tracked, so an abort stops it (SIGTERM, then SIGKILL after the
// grace period) and rejects with the abort reason. The promise settles only after the child has closed, so the caller never
// removes a folder that the child still writes in. A child that ignores SIGKILL for a second grace period is given up.
// A child that cannot start resolves with code null.
//
// The meter can watch the child (`meter.watch(child, { scratch, report })`). The handle that it returns has `stop(exit)`, which the
// library calls once, when the child has closed or failed. `stop` returns the name of a spent limit, or null. The meter can also
// call `report(limit)` at any time. Then the library stops only this child (SIGTERM, then SIGKILL, on its process group) and
// resolves with `spent: <limit>`. The abort signal outranks a spent limit.
function runChild(ctx, cmd, args, opts) {
  ctx.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = ctx.spawn(cmd, args, { ...opts, detached: POSIX, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve({ code: null, stdout: "" });
      return;
    }
    ctx.children.add(child);
    let stdout = "";
    let done = false;
    let timer;
    let spent = null;
    let stopped = false;
    let handle = null;
    // Ends the watch once. Returns the limit that the handle names, or null.
    const stopWatch = (exit) => {
      if (stopped) return null;
      stopped = true;
      try {
        return handle?.stop?.(exit) ?? null;
      } catch {
        return null;
      }
    };
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      stopWatch({ code: null, signal: null });
      ctx.signal?.removeEventListener("abort", onAbort);
      ctx.children.delete(child);
      fn(value);
    };
    // SIGTERM now, SIGKILL after the grace period, and a give-up after one more. `giveUp` settles the promise.
    const terminate = (giveUp) => {
      signalChild(child, "SIGTERM");
      timer = setTimeout(() => {
        signalChild(child, "SIGKILL");
        timer = setTimeout(giveUp, ctx.killGraceMs);
      }, ctx.killGraceMs);
    };
    function onAbort() {
      clearTimeout(timer);
      terminate(() => finish(reject, ctx.signal.reason));
    }
    const onSpent = (limit) => {
      if (done || spent || ctx.signal?.aborted) return;
      spent = limit;
      terminate(() => finish(resolve, { code: null, stdout: "", spent: limit }));
    };
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += String(d);
    });
    child.on("error", () => finish(resolve, { code: null, stdout: "" }));
    child.on("close", (code, signal) => {
      if (!ctx.signal?.aborted) {
        const limit = spent ?? stopWatch({ code, signal });
        // A child that the meter stopped may have left a grandchild: end the group before the clone is removed.
        if (limit && POSIX && Number.isInteger(child.pid)) signalChild(child, "SIGKILL");
        return finish(resolve, limit ? { code, stdout, spent: limit } : { code, stdout });
      }
      // The leader is gone, but a grandchild may have trapped SIGTERM: end the group before the clone is removed.
      if (POSIX && Number.isInteger(child.pid)) signalChild(child, "SIGKILL");
      return finish(reject, ctx.signal.reason);
    });
    handle = ctx.meter?.watch?.(child, { scratch: ctx.scratch, report: onSpent }) ?? null;
    if (ctx.signal?.aborted) onAbort();
  });
}

// Classifies the answer of one worker run. `worker` is the parsed JSON line, or null when there was none.
// Returns { status: "found" | "notFound" | "unstable" | "unreplayable", reason?, class? }.
export function classifyAttempt({ detector, ref }, worker) {
  if (!worker || worker.ok !== true || !Array.isArray(worker.ids)) return { status: "unstable", reason: typeof worker?.error === "string" && ID.test(worker.error) ? worker.error : "detector-error" };
  if (worker.ids.includes(ref)) {
    const cls = worker.classes?.[ref];
    return { status: "found", class: typeof cls === "string" && ID.test(cls) ? cls : "unknown" };
  }
  const failed = Array.isArray(worker.failed) ? worker.failed : [];
  // A suppression that the detector could not check is no proof that the finding is absent. Never report it as missed.
  if (detector === "eslint-suppressions") {
    if (failed.includes("rule-unavailable")) return { status: "unreplayable", reason: "config-unloadable" };
    if (failed.includes("stale-revision") || failed.includes("too-large")) return { status: "unstable", reason: "scan-failed" };
  }
  return { status: "notFound" };
}

const OUTCOME_OF = { detect: { found: "detected", notFound: "missed" }, clean: { found: "falseAlarm", notFound: "cleanPass" } };

// Joins the attempts of one case. Equal answers give the outcome of the expectation. Any other mix is unstable.
function settle(expected, attempts) {
  const key = (a) => `${a.status}:${a.reason ?? ""}`;
  const first = attempts[0];
  if (attempts.every((a) => key(a) === key(first))) {
    if (first.status === "found" || first.status === "notFound") return { outcome: OUTCOME_OF[expected][first.status] };
    return { outcome: first.status, reason: first.reason };
  }
  return { outcome: "unstable", reason: attempts.find((a) => a.status === "unstable")?.reason ?? "attempts-differ" };
}

const rate = (num, den) => (den === 0 ? null : num / den);

function bucketOf(rows) {
  const b = Object.fromEntries(OUTCOMES.map((o) => [o, rows.filter((r) => r.outcome === o).length]));
  return { ...b, detectionRate: rate(b.detected, b.detected + b.missed), falseAlarmRate: rate(b.falseAlarm, b.falseAlarm + b.cleanPass) };
}

// The pure aggregation: counts by detector, class and split. Unstable and unreplayable cases are counted, and are in no rate.
export function summarize(rows) {
  const by = (field) => {
    const keys = [...new Set(rows.map((r) => r[field]))].sort();
    return Object.fromEntries(keys.map((k) => [k, bucketOf(rows.filter((r) => r[field] === k))]));
  };
  return { byDetector: by("detector"), byClass: by("class"), bySplit: by("split") };
}

// Counts the rows that replay cannot replay, by reason and then by class.
function notReplayableByClass(rows) {
  // Object.fromEntries keeps a class such as "__proto__" as an own key; plain assignment would drop it.
  const countOf = (reason) => {
    const n = new Map();
    for (const r of rows) if (r.reason === reason) n.set(r.class, (n.get(r.class) ?? 0) + 1);
    return Object.fromEntries(n);
  };
  return { "detector-not-replayable": countOf("detector-not-replayable"), "input-not-replayable": countOf("input-not-replayable") };
}

function parseWorker(stdout) {
  const line = stdout.split("\n").filter((l) => l.trim()).pop();
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// The commands of a failures case, from the config of the source checkout: { setup, checks, test }. Only non-empty strings stay.
// Returns { setup: string|null, checks: string[], test: string|null }.
export function normalizeCommands(commands) {
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const checks = Array.isArray(commands?.checks) ? commands.checks.map(str).filter((v) => v !== null) : [];
  return { setup: str(commands?.setup), checks, test: str(commands?.test), coverage: normalizeCoverage(commands?.coverage) };
}

// `commands.coverage` as { command, lcov }, or null. The LCOV path must be a relative path with no `..` segment.
function normalizeCoverage(cov) {
  const command = typeof cov?.command === "string" ? cov.command.trim() : "";
  const lcov = typeof cov?.lcov === "string" ? cov.lcov.trim() : "";
  if (!command || !lcov || path.isAbsolute(lcov) || path.win32.isAbsolute(lcov) || lcov.split(/[\\/]/).includes("..")) return null;
  return { command, lcov };
}

// Exit codes of a shell whose child ended by a signal (128 + signal): SIGABRT (V8 heap abort), SIGKILL (out of memory), SIGXCPU
// (CPU limit) and SIGXFSZ (file size limit).
const SIGNAL_EXIT_LIMITS = Object.freeze({ 134: "memory", 137: "memory", 152: "cpuTime", 153: "disk" });

// Runs the repository commands in the clone: setup, each plain check, then the test. Each command is `sh -c <command>` in the
// clone, through runChild, so it gets the meter watch, the kernel limits, the env allowlist, the abort and the grant check.
// A failing setup is unreplayable (no evidence either way). The first failing check or test is the failure that the case records.
async function runCommands(ctx, c, { repo, env, tmp, cut }) {
  const { setup, checks, test } = ctx.commands;
  // The temp folder is inside the scratch folder, so the disk watch counts it and the cleanup removes it.
  const cmdEnv = { ...env, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  const cmds = [...(setup ? [{ kind: "setup", command: setup }] : []), ...checks.map((command) => ({ kind: "check", command })), ...(test ? [{ kind: "check", command: test }] : [])];
  for (const { kind, command } of cmds) {
    allowed(ctx);
    const r = await runChild(ctx, "sh", ["-c", command], { cwd: repo, env: cmdEnv, repoCommand: true });
    if (cut(r)) return cut(r);
    if (r.code === null) return { status: "unstable", reason: "command-error" };
    // The kernel limits reach nested processes, but the meter sees only the leader. A nested process that a limit ended makes
    // the shell exit with 128 + signal. That is a spent limit, not a finding.
    const limit = SIGNAL_EXIT_LIMITS[r.code];
    if (limit) return { status: "unreplayable", reason: "budget", limit };
    if (r.code !== 0) return kind === "setup" ? { status: "unreplayable", reason: "setup-failed" } : { status: "found", class: c.class ?? "unknown" };
  }
  return { status: "notFound" };
}

// Runs setup, then the coverage command, in the clone, then the coverage-gaps worker on the clone files and the LCOV file.
// A failing coverage command is no finding: failing tests can still write the LCOV. Only the LCOV counts. No LCOV, or an LCOV whose
// real path leaves the clone, is unreplayable (detector-error) and never a miss.
async function runCoverage(ctx, c, { repo, env, tmp, cut }) {
  const { setup, coverage } = ctx.commands;
  const cmdEnv = { ...env, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  const cmds = [...(setup ? [{ kind: "setup", command: setup }] : []), { kind: "coverage", command: coverage.command }];
  for (const { kind, command } of cmds) {
    allowed(ctx);
    const r = await runChild(ctx, "sh", ["-c", command], { cwd: repo, env: cmdEnv, repoCommand: true });
    if (cut(r)) return cut(r);
    if (r.code === null) return { status: "unstable", reason: "command-error" };
    const limit = SIGNAL_EXIT_LIMITS[r.code];
    if (limit) return { status: "unreplayable", reason: "budget", limit };
    if (kind === "setup" && r.code !== 0) return { status: "unreplayable", reason: "setup-failed" };
  }
  let lcov;
  try {
    const realRepo = fs.realpathSync(repo);
    lcov = fs.realpathSync(path.resolve(repo, coverage.lcov));
    if (!lcov.startsWith(realRepo + path.sep) || !fs.statSync(lcov).isFile()) return { status: "unreplayable", reason: "detector-error" };
  } catch {
    return { status: "unreplayable", reason: "detector-error" };
  }
  allowed(ctx);
  const args = [WORKER, JSON.stringify({ detector: c.environment.detector.id, root: repo, revision: c.base, repository: c.repository, lcov, target: c.input.path })];
  const w = await runChild(ctx, process.execPath, args, { cwd: repo, env });
  if (cut(w)) return cut(w);
  const parsed = parseWorker(w.stdout);
  if (parsed?.ok !== true) return { status: "unreplayable", reason: "detector-error" };
  return classifyAttempt({ detector: c.environment.detector.id, ref: c.input.ref }, parsed);
}

// One attempt: a fresh clone, a detached checkout of `base` with hooks off, then one worker child (a detector) or the repository
// commands (a failures case). The scratch folder is removed in `finally`, also after an error or an abort.
async function attempt(ctx, c) {
  const dir = allowed(ctx);
  const scratch = guardWrite(dir, path.join(dir, "clones", `${ctx.run}-${++ctx.n}`));
  const repo = path.join(scratch, "repo");
  const home = path.join(scratch, "home");
  const hooks = path.join(scratch, "hooks");
  const tmp = path.join(scratch, "tmp");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(hooks, { recursive: true });
  fs.mkdirSync(tmp, { recursive: true });
  ctx.scratch = scratch;
  // A child that the meter stopped ends the attempt: the case is unreplayable (budget) and the run stops on that limit.
  const cut = (r) => (r.spent ? { status: "unreplayable", reason: "budget", limit: r.spent } : null);
  try {
    const env = childEnv(home, ctx.parentEnv);
    const clone = await runChild(ctx, "git", ["-c", `core.hooksPath=${hooks}`, "clone", "--quiet", "--no-hardlinks", "--no-checkout", "--", ctx.sourceRoot, repo], { cwd: scratch, env });
    if (cut(clone)) return cut(clone);
    if (clone.code !== 0) return { status: "unstable", reason: "clone-failed" };
    allowed(ctx);
    const checkout = await runChild(ctx, "git", ["-c", `core.hooksPath=${hooks}`, "checkout", "--quiet", "--detach", c.base], { cwd: repo, env });
    if (cut(checkout)) return cut(checkout);
    if (checkout.code !== 0) return { status: "unreplayable", reason: "base-unavailable" };
    allowed(ctx);
    if (isFailures(c)) return await runCommands(ctx, c, { repo, env, tmp, cut });
    if (isCoverage(c)) return await runCoverage(ctx, c, { repo, env, tmp, cut });
    const args = [WORKER, JSON.stringify({ detector: c.environment.detector.id, root: repo, revision: c.base, repository: c.repository })];
    const w = await runChild(ctx, process.execPath, args, { cwd: repo, env });
    if (cut(w)) return cut(w);
    const parsed = parseWorker(w.stdout);
    if (w.code !== 0 && !(parsed?.ok === false)) return { status: "unstable", reason: "worker-exit" };
    return classifyAttempt({ detector: c.environment.detector.id, ref: c.input.ref }, parsed);
  } finally {
    removeScratch(ctx, scratch);
  }
}

// After an abort the abort reason stays the error that the caller sees. Any other failure to clean up is reported.
function removeScratch(ctx, scratch) {
  try {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (e) {
    if (!ctx.signal?.aborted) throw e;
    ignore("the abort reason outranks a failed removal of the scratch clone", e);
  }
}

// A source with classes needs a class: a 1.0 case has none, so it is "unknown" and replay refuses it.
const replayableCase = (c) => replayable({ detector: c.environment.detector.id, input: c.input.kind, class: c.class ?? "unknown" });
const isFailures = (c) => c.environment.detector.id === FAILURES_ID;
const isCoverage = (c) => c.environment.detector.id === "coverage-gaps";

// The reason a case has no attempt, or null. A failures case with no plain check and no test command has nothing to run.
// A coverage-gaps case with no `commands.coverage` has nothing to run either.
function notReplayable(c, cmds) {
  const why = replayableCase(c);
  if (why) return why;
  if (isFailures(c) && cmds.checks.length === 0 && !cmds.test) return "command-missing";
  return isCoverage(c) && !cmds.coverage ? "command-missing" : null;
}

// Writes replay.json. The gate and the signal are asked again just before the rename, so a revocation or an abort during the
// write leaves no new file and no temp file.
function writeReplay({ env = process.env, slug, result, signal, io = {} } = {}) {
  const dir = allowed({ env, slug, signal });
  const rename = io.rename ?? fs.renameSync;
  atomicWrite(dir, REPLAY_FILE, `${JSON.stringify(result)}\n`, {
    ...io,
    rename: (from, to) => {
      allowed({ env, slug, signal });
      rename(from, to);
    },
  });
}

// The last replay result of one granted repository, or null when no replay ran. A damaged file throws. The caller judges the content
// (checkIntake treats an unusable result as "replay-missing").
export function readReplay({ env = process.env, slug, signal } = {}) {
  const dir = allowed({ env, slug, signal });
  const file = guardWrite(dir, path.join(dir, REPLAY_FILE));
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${REPLAY_FILE} is damaged (not-json). Run eva:replay again.`);
  }
}

function checkArgs(attempts, sourceRoot) {
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > MAX_ATTEMPTS) throw new Error(`attempts must be an integer from 1 to ${MAX_ATTEMPTS}`);
  if (typeof sourceRoot !== "string" || sourceRoot === "") throw new Error("sourceRoot is required");
}

// The cases as validated records of this repository, in id order. Throws before any clone when one case is refused.
function checkCases(cases, slug) {
  return (Array.isArray(cases) ? cases : []).map((raw, i) => {
    let c;
    try {
      c = parseCase(serializeCase(raw));
    } catch (e) {
      throw new Error(`case ${i} is refused: ${e.message}`);
    }
    if (c.repository !== slug) throw new Error(`case ${i} is refused: it belongs to another repository`);
    return c;
  }).sort((a, b) => Number(a.id > b.id) - Number(a.id < b.id));
}

// Runs the attempts of one case. { results, budget, limit }: `budget` is true when the meter said no before the attempts were
// done, or stopped a child. `limit` is the name of the spent limit, or null when the meter gave none.
// An unreplayable attempt stops the others: the answer would not change.
async function attemptsOf(ctx, c, attempts, meter) {
  const results = [];
  for (let i = 0; i < attempts; i++) {
    allowed(ctx);
    const ok = await meter.allow();
    if (ok !== true) return { results, budget: true, limit: typeof ok === "string" ? ok : null };
    results.push(await attempt(ctx, c));
    const last = results.at(-1);
    if (last.reason === "budget" && last.limit) return { results, budget: true, limit: last.limit };
    if (last.status === "unreplayable") break;
  }
  return { results, budget: false, limit: null };
}

// Replays the cases of one granted repository. `cases` are replay cases (the `case` of each store entry). Returns
// { result, written }. Throws the gate's reason when there is no grant (nothing is cloned or written) and the abort reason
// on an abort (the scratch clone is removed and replay.json is not written).
export async function runReplay({ env = process.env, slug, cases, sourceRoot, attempts = 2, spawn = nodeSpawn, clock = Date.now, meter = { allow: () => true }, beforeCase, signal, io, killGraceMs = DEFAULT_GRACE_MS, commands } = {}) {
  allowed({ env, slug, signal });
  checkArgs(attempts, sourceRoot);
  const list = checkCases(cases, slug);
  const cmds = normalizeCommands(commands);
  const ctx = { commands: cmds, env, slug, signal, spawn, meter, scratch: null, sourceRoot: path.resolve(sourceRoot), killGraceMs, children: new Set(), run: crypto.randomBytes(4).toString("hex"), n: 0, parentEnv: process.env };
  const rows = [];
  const classOf = new Map();
  let stopped = null;
  let limit = null;
  for (const c of list) {
    const row = { id: c.id, pair: c.pair, split: c.split, detector: c.environment.detector.id, ref: c.input.ref, expected: c.expected };
    // A failures case with no plain check and no test command has nothing to run: no clone, no beforeCase, no budget.
    const why = notReplayable(c, cmds);
    // A case that replay cannot replay has no attempt, so its class is the stored one (unknown for an old case).
    // A failures case has its stored class on every row, also after an attempt.
    if (why || isFailures(c)) classOf.set(row.ref, c.class);
    if (why || stopped) {
      rows.push({ ...row, outcome: "unreplayable", reason: why ?? stopped });
      continue;
    }
    // The caller can ask the run to give way before a case that needs a clone.
    if ((await beforeCase?.()) === "yielded") {
      stopped = "yielded";
      rows.push({ ...row, outcome: "unreplayable", reason: "yielded" });
      continue;
    }
    const { results, budget, limit: spent } = await attemptsOf(ctx, c, attempts, meter);
    for (const r of results) if (r.status === "found") classOf.set(row.ref, r.class);
    if (budget) {
      stopped = "budget";
      limit = spent;
    }
    rows.push(budget ? { ...row, outcome: "unreplayable", reason: "budget" } : { ...row, ...settle(c.expected, results) });
  }
  const done = rows.map(({ ref, expected, ...r }) => ({ ...r, class: classOf.get(ref) ?? "unknown" }));
  const result = {
    v: REPLAY_VERSION,
    kind: REPLAY_KIND,
    repository: slug,
    at: new Date(clock()).toISOString(),
    attempts,
    stopped,
    limit,
    cases: done.map(({ id, pair, split, detector, class: cls, outcome, reason }) => ({ id, pair, split, detector, class: cls, outcome, ...(reason ? { reason } : {}) })),
    quarantine: done.filter((r) => r.outcome === "unstable").map((r) => r.id),
    counts: { ...summarize(done), notReplayableByClass: notReplayableByClass(done) },
  };
  writeReplay({ env, slug, result, signal, io });
  return { result, written: true };
}
