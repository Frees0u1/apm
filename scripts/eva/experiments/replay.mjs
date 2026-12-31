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

const REPLAY_VERSION = 1;
const REPLAY_KIND = "eva.replay";
export const REPLAY_FILE = "replay.json";
const REPLAYABLE_DETECTORS = Object.freeze(["doc-links", "eslint-suppressions"]);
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
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
      ctx.children.delete(child);
      fn(value);
    };
    function onAbort() {
      signalChild(child, "SIGTERM");
      timer = setTimeout(() => {
        signalChild(child, "SIGKILL");
        timer = setTimeout(() => finish(reject, ctx.signal.reason), ctx.killGraceMs);
      }, ctx.killGraceMs);
    }
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += String(d);
    });
    child.on("error", () => finish(resolve, { code: null, stdout: "" }));
    child.on("close", (code) => {
      if (!ctx.signal?.aborted) return finish(resolve, { code, stdout });
      // The leader is gone, but a grandchild may have trapped SIGTERM: end the group before the clone is removed.
      if (POSIX && Number.isInteger(child.pid)) signalChild(child, "SIGKILL");
      return finish(reject, ctx.signal.reason);
    });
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

function parseWorker(stdout) {
  const line = stdout.split("\n").filter((l) => l.trim()).pop();
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

// One attempt: a fresh clone, a detached checkout of `base` with hooks off, one worker child. The scratch folder is removed
// in `finally`, also after an error or an abort.
async function attempt(ctx, c) {
  const dir = allowed(ctx);
  const scratch = guardWrite(dir, path.join(dir, "clones", `${ctx.run}-${++ctx.n}`));
  const repo = path.join(scratch, "repo");
  const home = path.join(scratch, "home");
  const hooks = path.join(scratch, "hooks");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(hooks, { recursive: true });
  try {
    const env = childEnv(home, ctx.parentEnv);
    const clone = await runChild(ctx, "git", ["-c", `core.hooksPath=${hooks}`, "clone", "--quiet", "--no-hardlinks", "--no-checkout", "--", ctx.sourceRoot, repo], { cwd: scratch, env });
    if (clone.code !== 0) return { status: "unstable", reason: "clone-failed" };
    allowed(ctx);
    const checkout = await runChild(ctx, "git", ["-c", `core.hooksPath=${hooks}`, "checkout", "--quiet", "--detach", c.base], { cwd: repo, env });
    if (checkout.code !== 0) return { status: "unreplayable", reason: "base-unavailable" };
    allowed(ctx);
    const args = [WORKER, JSON.stringify({ detector: c.environment.detector.id, root: repo, revision: c.base, repository: c.repository })];
    const w = await runChild(ctx, process.execPath, args, { cwd: repo, env });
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

function replayable(c) {
  if (!REPLAYABLE_DETECTORS.includes(c.environment.detector.id)) return "detector-not-replayable";
  if (c.input.kind !== "eva.sample") return "input-not-replayable";
  return null;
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

// Runs the attempts of one case. { results, budget }: `budget` is true when the meter said no before the attempts were done.
// An unreplayable attempt stops the others: the answer would not change.
async function attemptsOf(ctx, c, attempts, meter) {
  const results = [];
  for (let i = 0; i < attempts; i++) {
    allowed(ctx);
    if (!(await meter.allow())) return { results, budget: true };
    results.push(await attempt(ctx, c));
    if (results.at(-1).status === "unreplayable") break;
  }
  return { results, budget: false };
}

// Replays the cases of one granted repository. `cases` are replay cases (the `case` of each store entry). Returns
// { result, written }. Throws the gate's reason when there is no grant (nothing is cloned or written) and the abort reason
// on an abort (the scratch clone is removed and replay.json is not written).
export async function runReplay({ env = process.env, slug, cases, sourceRoot, attempts = 2, spawn = nodeSpawn, clock = Date.now, meter = { allow: () => true }, signal, io, killGraceMs = DEFAULT_GRACE_MS } = {}) {
  allowed({ env, slug, signal });
  checkArgs(attempts, sourceRoot);
  const list = checkCases(cases, slug);
  const ctx = { env, slug, signal, spawn, sourceRoot: path.resolve(sourceRoot), killGraceMs, children: new Set(), run: crypto.randomBytes(4).toString("hex"), n: 0, parentEnv: process.env };
  const rows = [];
  const classOf = new Map();
  let stopped = null;
  for (const c of list) {
    const row = { id: c.id, pair: c.pair, split: c.split, detector: c.environment.detector.id, ref: c.input.ref, expected: c.expected };
    const why = replayable(c);
    if (why || stopped) {
      rows.push({ ...row, outcome: "unreplayable", reason: why ?? "budget" });
      continue;
    }
    const { results, budget } = await attemptsOf(ctx, c, attempts, meter);
    for (const r of results) if (r.status === "found") classOf.set(row.ref, r.class);
    if (budget) stopped = "budget";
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
    cases: done.map(({ id, pair, split, detector, class: cls, outcome, reason }) => ({ id, pair, split, detector, class: cls, outcome, ...(reason ? { reason } : {}) })),
    quarantine: done.filter((r) => r.outcome === "unstable").map((r) => r.id),
    counts: summarize(done),
  };
  writeReplay({ env, slug, result, signal, io });
  return { result, written: true };
}
