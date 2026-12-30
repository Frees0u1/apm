// The data of the host and container runner comparison (docs/development.md, "Host load experiment"):
//   node scripts/host-load-experiment.mjs sample [--every <minutes>]
//   node scripts/host-load-experiment.mjs report --switch <time> [--from <time>] [--to <time>]
// `sample` appends one host reading to `host-load-samples.jsonl` in the state directory. `report` compares the window
// before the runner switch with the window after it, from those samples, the run log of `apm-flow test`
// (`test-runs.jsonl`) and the engine run registry. The report prints counts, short SHAs, times and figures only.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { loadConfig, primaryRoot } from "../workflow/lib/config.mjs";
import { stateDir } from "../workflow/lib/state.mjs";
import { listRuns } from "../workflow/lib/engine/runs.mjs";
import { containerSettings } from "../workflow/lib/test-slot.mjs";
import { percentile } from "../workflow/lib/flow-stats.mjs";
import { shortSha } from "../shared/helpers.mjs";

const SAMPLES_FILE = "host-load-samples.jsonl";
const RUNS_FILE = "test-runs.jsonl";
const DEFAULT_EVERY_MINUTES = 5;
const PROBE_FILES = 3;
const PROBE_TIMEOUT_MS = 10_000;

// The CPU time of `ps` (`[[dd-]hh:]mm:ss[.cc]` or `m:ss.cc`) in seconds, or null.
export function parseCpuTime(text) {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(String(text ?? ""));
  return m ? Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null;
}

// fseventsd from the output of `ps -axo rss=,time=,comm=` (rss in KB): { rssMB, cpuSeconds }, or null when no line names it.
// The line match is the one of parseFseventsdRss (workflow/lib/engine/host-load.mjs); the command may be a full path.
export function parseFseventsdPs(out) {
  for (const line of String(out ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (m && m[3].split("/").pop() === "fseventsd") return { rssMB: Math.round(Number(m[1]) / 1024), cpuSeconds: parseCpuTime(m[2]) };
  }
  return null;
}

// The time from the write of 3 files until the watcher saw all 3 events, in ms, or null on timeout.
// `watch({ onEvent }, use)` calls `use({ writeAll() })` while it watches, gives back what `use` gives, and cleans up after:
// the writes go through it, so a test needs no real watch.
export async function probeDelay({ watch, now, timeout = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), timeoutMs = PROBE_TIMEOUT_MS }) {
  const seen = new Set();
  let done;
  const all = new Promise((resolve) => { done = resolve; });
  const onEvent = (name) => { seen.add(name); if (seen.size >= PROBE_FILES) done(true); };
  return watch({ onEvent }, async (handle) => {
    const start = now();
    handle.writeAll();
    const ok = await Promise.race([all, timeout(timeoutMs).then(() => false)]);
    return ok ? now() - start : null;
  });
}

// The real watcher: 3 files in a new temporary folder, removed when `use` ends.
async function dirWatch({ onEvent }, use) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-probe-"));
  try {
    const watcher = fs.watch(dir, (_type, name) => name && onEvent(String(name)));
    try {
      return await use({ writeAll: () => { for (let i = 0; i < PROBE_FILES; i++) fs.writeFileSync(path.join(dir, `p${i}`), "x"); } });
    } finally {
      watcher.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export const CONFIG_NOTE = "config unreadable; last good values";

// The settings of one sample: `deps.config` is a function (read for each sample) or a plain object (old form).
// A function that throws gives the last good values of `deps.lastConfig` and the fixed note. The note holds no error text.
function readSettings(deps) {
  if (typeof deps.config !== "function") return { settings: deps.config ?? {} };
  try {
    const settings = deps.config() ?? {};
    deps.lastConfig = settings;
    return { settings };
  } catch {
    return { settings: deps.lastConfig ?? {}, note: CONFIG_NOTE };
  }
}

// One sample, appended to `file` as a JSON line. deps: { ps(), watch, now(), load(), config() or config, append(file, line), file }.
// `config()` is called for each sample, so a change of the config shows in the next sample.
export async function sample(deps) {
  const ps = parseFseventsdPs(deps.ps());
  let probeMs = null;
  try {
    probeMs = await probeDelay({ watch: deps.watch, now: deps.now, timeout: deps.timeout });
  } catch {
    probeMs = null;
  }
  const { load5, cores } = deps.load();
  const { settings, note } = readSettings(deps);
  const row = {
    at: new Date(deps.now()).toISOString(),
    rssMB: ps?.rssMB ?? null, cpuSeconds: ps?.cpuSeconds ?? null, probeMs, load5, cores,
    capacity: settings.capacity ?? null, testSlots: settings.testSlots ?? null, testRunner: settings.testRunner ?? "host",
    ...(note ? { note } : {}),
  };
  deps.append(deps.file, `${JSON.stringify(row)}\n`);
  return row;
}

const round = (v, d = 1) => (v === null || v === undefined ? null : Number(v.toFixed(d)));
const at = (iso) => (iso ? Date.parse(iso) : NaN);
const runAt = (r) => at(r.times?.reported ?? r.times?.ended ?? r.times?.updated);
const runStart = (r) => at(r.times?.started ?? r.times?.admitted);
const runEnd = (r) => at(r.times?.ended ?? r.times?.reported ?? r.times?.updated);

// Pass or fail of a full run as the command saw it.
const localResult = (r) => (r.code === 0 && !r.signal ? "pass" : "fail");

// A CI conclusion list to one word: success when all succeeded, failure when one failed, null when none ran or one runs.
export function ciWord(conclusions) {
  if (!conclusions.length || conclusions.some((c) => !c)) return null;
  return conclusions.every((c) => c === "success") ? "success" : "failure";
}

// The CPU time that fseventsd used in one window: the sum of the positive steps between successive readings.
// A reading that is lower than the one before it means that the daemon restarted: it counts as a restart and adds zero.
export function cpuGrowth(cpu) {
  let growth = 0;
  let restarts = 0;
  for (let i = 1; i < cpu.length; i++) {
    if (cpu[i] > cpu[i - 1]) growth += cpu[i] - cpu[i - 1];
    else if (cpu[i] < cpu[i - 1]) restarts++;
  }
  return { growth: cpu.length ? round(growth, 2) : null, restarts };
}

function windowFigures({ samples, testRuns, runs, ci }) {
  const rss = samples.map((s) => s.rssMB).filter(Number.isFinite);
  const cpu = samples.map((s) => s.cpuSeconds).filter(Number.isFinite);
  const probes = samples.map((s) => s.probeMs);
  const probeOk = probes.filter(Number.isFinite);
  const load = samples.map((s) => s.load5).filter(Number.isFinite);
  const walls = testRuns.map((r) => r.wallMs).filter(Number.isFinite);
  const settings = new Set(samples.map((s) => JSON.stringify([s.capacity ?? null, s.testSlots ?? null])));
  const checked = testRuns.filter((r) => r.head).map((r) => ({ head: shortSha(r.head), local: localResult(r), ci: ci(r.head) }));
  return {
    samples: samples.length,
    changed: settings.size > 1,
    fseventsd: {
      rssMB: { first: rss[0] ?? null, last: rss.at(-1) ?? null, max: rss.length ? Math.max(...rss) : null, growth: rss.length ? rss.at(-1) - rss[0] : null },
      cpuSeconds: { first: cpu[0] ?? null, last: cpu.at(-1) ?? null, ...cpuGrowth(cpu) },
    },
    probe: { n: probes.length, timeouts: probes.length - probeOk.length, p50: percentile(probeOk, 50), p95: percentile(probeOk, 95), max: probeOk.length ? Math.max(...probeOk) : null },
    load5: { avg: load.length ? round(load.reduce((a, b) => a + b, 0) / load.length, 2) : null, max: load.length ? Math.max(...load) : null },
    fullRuns: { n: testRuns.length, container: testRuns.filter((r) => r.runner === "container").length, fallbacks: testRuns.filter((r) => r.fallback).length, wallMs: { p50: percentile(walls, 50), p95: percentile(walls, 95) } },
    handovers: runs.filter((r) => r.role === "implementer" && r.result?.status === "awaiting-approval").length,
    checked,
  };
}

// The comparison of the window before `switchAt` with the window after it. deps: { samples, testRuns, runs, ci(head) }.
// `ci(head)` gives "success", "failure" or null (no conclusion yet) for a head. Returns the figures and the text.
export function report(deps, { switchAt, from = -Infinity, to = Infinity }) {
  const inRange = (t, lo, hi) => Number.isFinite(t) && t >= lo && t < hi;
  const cache = new Map();
  const ci = (head) => { if (!cache.has(head)) cache.set(head, deps.ci(head) ?? null); return cache.get(head); };
  const windows = [["before", from, switchAt], ["after", switchAt, to]].map(([name, lo, hi]) => [name, windowFigures({
    samples: deps.samples.filter((s) => inRange(at(s.at), lo, hi)),
    testRuns: deps.testRuns.filter((r) => inRange(r.startedAt, lo, hi)),
    runs: deps.runs.filter((r) => inRange(runAt(r), lo, hi)),
    ci,
  })]);
  const crossing = [...new Set(deps.runs.filter((r) => runStart(r) < switchAt && runEnd(r) >= switchAt && r.ref?.issue).map((r) => r.ref.issue))].sort((a, b) => a - b);
  const out = { switchAt: new Date(switchAt).toISOString(), windows: Object.fromEntries(windows), crossing };
  return { ...out, text: format(out) };
}

const show = (v, unit = "") => (v === null || v === undefined ? "n/a" : `${v}${unit}`);

function format(r) {
  const lines = [`Runner switch at ${r.switchAt}`];
  for (const [name, w] of Object.entries(r.windows)) {
    const f = w.fseventsd;
    lines.push("", `Window ${name}: ${w.samples} samples${w.changed ? " (CHANGED: dispatch.capacity or testSlots differ inside this window)" : ""}`);
    lines.push(`  fseventsd memory MB: first ${show(f.rssMB.first)}, last ${show(f.rssMB.last)}, max ${show(f.rssMB.max)}, growth ${show(f.rssMB.growth)}`);
    lines.push(`  fseventsd CPU seconds: first ${show(f.cpuSeconds.first)}, last ${show(f.cpuSeconds.last)}, growth ${show(f.cpuSeconds.growth)}${f.cpuSeconds.restarts ? ` (fseventsd restarted ${f.cpuSeconds.restarts} time${f.cpuSeconds.restarts === 1 ? "" : "s"} in this window; the growth adds the steps between restarts)` : ""}`);
    lines.push(`  probe delay ms: p50 ${show(w.probe.p50)}, p95 ${show(w.probe.p95)}, max ${show(w.probe.max)}, timeouts ${w.probe.timeouts} of ${w.probe.n}`);
    lines.push(`  load average (5 min): avg ${show(w.load5.avg)}, max ${show(w.load5.max)}`);
    lines.push(`  full runs: ${w.fullRuns.n} (container ${w.fullRuns.container}, host after fallback ${w.fullRuns.fallbacks}), wall ms p50 ${show(w.fullRuns.wallMs.p50)}, p95 ${show(w.fullRuns.wallMs.p95)}`);
    lines.push(`  handovers: ${w.handovers}`);
    const agree = w.checked.filter((c) => c.ci && ((c.local === "pass") === (c.ci === "success"))).length;
    const known = w.checked.filter((c) => c.ci).length;
    lines.push(`  local result against CI of the same head: ${agree} of ${known} agree, ${w.checked.length - known} without a CI conclusion`);
    for (const c of w.checked) lines.push(`    ${c.head} local ${c.local}, CI ${c.ci ?? "unknown"}`);
  }
  lines.push("", `Issues whose runs cross the switch: ${r.crossing.length ? r.crossing.map((n) => `#${n}`).join(", ") : "none"}`);
  return lines.join("\n");
}

function readLines(file) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
  } catch {
    return [];
  }
}

const RUNS_PER_HEAD = 20;
const GH_OPTIONS = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 };
const runConclusion = (r) => (r.status === "completed" ? r.conclusion : null);

// The CI conclusion of a head with `gh`: the conclusions of its workflow runs, or null on any failure.
export function ghCi(head, runner = execFileSync) {
  try {
    const out = runner("gh", ["run", "list", "--commit", head, "--json", "status,conclusion", "--limit", String(RUNS_PER_HEAD)], GH_OPTIONS);
    return ciWord(JSON.parse(out).map(runConclusion));
  } catch {
    return null;
  }
}

// The CI conclusions of all heads from one `gh` call: a Map from the full head SHA to its word (the latest 20 runs of the head),
// or null when the call fails or its output is not a list. A head that is not in the Map is not in the latest 1000 runs.
export function ghCiBatch(runner = execFileSync) {
  try {
    const rows = JSON.parse(runner("gh", ["run", "list", "--json", "headSha,status,conclusion", "--limit", "1000"], GH_OPTIONS));
    if (!Array.isArray(rows)) return null;
    const groups = new Map();
    for (const r of rows) {
      if (typeof r?.headSha !== "string") continue;
      const list = groups.get(r.headSha) ?? [];
      if (list.length < RUNS_PER_HEAD) list.push(runConclusion(r));
      groups.set(r.headSha, list);
    }
    return new Map([...groups].map(([head, list]) => [head, ciWord(list)]));
  } catch {
    return null;
  }
}

// The `ci(head)` of a report: one lazy batch call on the first head, then a call for each head that the batch does not hold.
// A failed batch sends every head to the call for one commit. A head in the batch with a run in progress stays unknown.
export function makeGhCi(runner = execFileSync) {
  let batch;
  return (head) => {
    if (batch === undefined) batch = ghCiBatch(runner);
    return batch?.has(head) ? batch.get(head) : ghCi(head, runner);
  };
}

const time = (value, name) => {
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw new Error(`${name}: not a time (use an ISO time such as 2026-12-28T10:00:00Z)`);
  return t;
};

// `--every` with no value means the default interval.
const withEveryDefault = (argv) => argv.flatMap((a, i) => (a === "--every" && (i === argv.length - 1 || argv[i + 1].startsWith("--")) ? [a, String(DEFAULT_EVERY_MINUTES)] : [a]));

const USAGE = "usage: host-load-experiment sample [--every <minutes>]\n       host-load-experiment report --switch <time> [--from <time>] [--to <time>]";
const defaultIo = { out: (t) => process.stdout.write(`${t}\n`), err: (t) => process.stderr.write(`${t}\n`) };

// Waits `ms`, or until `stopped()` turns true (checked twice a second).
async function pause(ms, stopped) {
  for (let left = ms; left > 0 && !stopped(); left -= 500) await new Promise((resolve) => setTimeout(resolve, Math.min(500, left)));
}

// The three settings that a sample records, from a loaded config. testRunner is the runner that `apm-flow test` selects
// from the repository key testContainer.
export const settingsOf = (config) => ({ capacity: config.dispatch?.capacity, testSlots: config.engine?.hostLoad?.testSlots ?? null, testRunner: containerSettings(config).runner });

async function runSample({ every }, { root, dir }, io) {
  const deps = {
    ps: () => (process.platform === "darwin" ? execFileSync("/bin/ps", ["-axo", "rss=,time=,comm="], { encoding: "utf8", timeout: 2000 }) : ""),
    watch: dirWatch, now: Date.now, load: () => ({ load5: round(os.loadavg()[1], 2), cores: os.availableParallelism() }),
    config: () => settingsOf(loadConfig(root)),
    append: (file, line) => fs.appendFileSync(file, line), file: path.join(dir, SAMPLES_FILE),
  };
  let stop = false;
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { stop = true; });
  do {
    io.out(JSON.stringify(await sample(deps)));
    if (every !== null) await pause(every * 60_000, () => stop);
  } while (every !== null && !stop);
  return 0;
}

function runReport(values, { dir }, io) {
  let range;
  try {
    range = { switchAt: time(values.switch, "--switch"), ...(values.from ? { from: time(values.from, "--from") } : {}), ...(values.to ? { to: time(values.to, "--to") } : {}) };
  } catch (e) {
    io.err(e.message);
    return 2;
  }
  io.out(report({ samples: readLines(path.join(dir, SAMPLES_FILE)), testRuns: readLines(path.join(dir, RUNS_FILE)), runs: listRuns(dir), ci: makeGhCi() }, range).text);
  return 0;
}

async function main(argv, io = defaultIo) {
  let parsed;
  try {
    parsed = parseArgs({ args: withEveryDefault(argv), allowPositionals: true, options: { every: { type: "string" }, switch: { type: "string" }, from: { type: "string" }, to: { type: "string" } } });
  } catch (e) {
    io.err(`${e.message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [sub, ...rest] = positionals;
  const every = values.every === undefined ? null : Number(values.every);
  if (rest.length || (sub === "sample" && every !== null && !(every > 0)) || (sub === "report" && !values.switch) || !["sample", "report"].includes(sub)) {
    io.err(USAGE);
    return 2;
  }
  const root = primaryRoot();
  const where = { root, dir: stateDir(root) };
  return sub === "sample" ? runSample({ every }, where, io) : runReport(values, where, io);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
