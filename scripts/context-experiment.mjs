// Offline comparison of Claude Code implementer turns. No agent, network or engine writes.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { statePath, writeJson } from "../workflow/lib/state.mjs";
import { execFileSync } from "node:child_process";
import { handoverReport, rulesReport } from "../workflow/lib/handover-experiment.mjs";
import { listRuns } from "../workflow/lib/engine/runs.mjs";
import { readEvents, readRecords, DECISIONS } from "../workflow/lib/engine/store.mjs";
import { parseSince } from "../workflow/lib/stats.mjs";

const model = "claude-sonnet-5-5";
const total = (rows, key) => rows.reduce((n, r) => n + r[key], 0);
const mean = (rows, key) => rows.length ? total(rows, key) / rows.length : null;
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));

// Run records sit directly in runs/ (older layout) or in runs/YYYY-MM-DD/ folders.
function runFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name) ? runFiles(path.join(dir, e.name))
      : e.isFile() && e.name.endsWith(".json") ? [path.join(dir, e.name)] : []);
}

// Only Claude Code transcripts carry usable cache accounting. Other providers stay visible but unpriced.
const usageProviders = new Set(["claude"]);

// Standard Sonnet 5.5 USD per million tokens. Never use this as subscription usage.
export function usage(u) {
  const input = u.input_tokens, output = u.output_tokens;
  const write = u.cache_creation_input_tokens, hit = u.cache_read_input_tokens;
  const hour = u.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const short = u.cache_creation?.ephemeral_5m_input_tokens ?? 0;
  if (![input, output, write, hit, hour, short].every(n => Number.isSafeInteger(n) && n >= 0)
      || hour + short !== write) throw Error("Incomplete token counts or unknown cache lifetime");
  return { input, output, write, hit, hour, usd: (2*input + 10*output + 4*hour + 2.5*short + 0.1*hit)/1e6 };
}

async function scan(file, turns, seen, errors, allowIncompleteUsage, requestTimes) {
  let current, previous;
  const times = [];
  requestTimes.set(file, times);
  const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let r;
    try { r = JSON.parse(line); } catch { errors.invalidLines++; continue; }
    if (r.type === "user") {
      const c = r.message?.content;
      const text = typeof c === "string" ? c : (c ?? []).filter(x => x.type === "text").map(x => x.text).join("\n");
      if (text.includes("## This turn:")) {
        const id = text.match(/Set "run":\s*"([a-f0-9]{12})", "role": "implementer"/)?.[1] ??
          text.match(/"run":\s*"([a-f0-9]{12})"/)?.[1];
        current = turns.get(id);
        if (current && current.cwd !== r.cwd) current = undefined;
      }
    }
    if (r.type !== "assistant" || !r.message?.usage || r.message.model === "<synthetic>") continue;
    const at = Date.parse(r.timestamp);
    const gap = previous == null ? null : Math.round((at - previous) / 1000);
    previous = at;
    if (Number.isFinite(at)) times.push(at);
    if (!current || current.excluded || at < current.start || at >= current.end || current.cwd !== r.cwd) continue;
    if (!r.requestId || r.message.model !== model || !Number.isFinite(at)) {
      current.excluded = "unsupported or unidentified request";
      continue;
    }
    if (seen.has(r.requestId)) continue;
    seen.add(r.requestId);
    let counts;
    try {
      counts = usage(r.message.usage);
    } catch (error) {
      if (!allowIncompleteUsage) throw error;
      current.excluded = "incomplete usage";
      continue;
    }
    if (!current.requests) {
      current.gapSeconds = gap;
      current.firstAt = at;
      current.file = file;
      current.firstWrite = counts.write;
      current.firstRead = counts.hit;
    }
    current.requests++;
    for (const [key, value] of Object.entries(counts)) current[key] = (current[key] ?? 0) + value;
  }
}

export async function collect(dir, projects, profile, from, to) {
  if (!(Date.parse(from) < Date.parse(to))) throw Error("Expected an increasing time window");
  const runs = runFiles(dir).map(read)
    .filter(r => r.profile === profile && r.provider && r.times?.admitted &&
      Date.parse(r.times.admitted) >= Date.parse(from) && Date.parse(r.times.admitted) < Date.parse(to))
    .sort((a,b) => a.times.admitted.localeCompare(b.times.admitted));
  return { profile, from, to, ...await collectRunSample(runs, projects, to) };
}

async function collectRunSample(runs, projects, to, { allowIncompleteUsage = false } = {}) {
  const turns = new Map(), files = new Set(), checks = [];
  for (const r of runs) {
    const base = { run: r.run, issue: r.ref.issue, pr: r.ref.pr, phase: r.phase, at: r.times.admitted,
      provider: r.provider, model: r.model, effort: r.thinking, status: r.result?.status ?? r.state };
    if (r.role === "verifier") checks.push(base);
    if (r.role !== "implementer") continue;
    const turn = { ...base, cwd: r.cwd, start: Date.parse(base.at), end: Date.parse(r.times.ended), requests: 0 };
    turns.set(r.run, turn);
    if (!usageProviders.has(r.provider)) {
      turn.excluded = `no usage source for ${r.provider}`;
      continue;
    }
    if (!r.cwd || !Number.isFinite(turn.end) || turn.end > Date.parse(to)) {
      turn.excluded = "unfinished or missing workspace";
      continue;
    }
    const folder = path.join(projects, r.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    if (!fs.existsSync(folder)) continue;
    for (const name of fs.readdirSync(folder)) {
      const file = path.join(folder, name);
      if (name.endsWith(".jsonl") && fs.statSync(file).mtimeMs >= turn.start) files.add(file);
    }
  }
  const seen = new Set(), errors = { invalidLines: 0 };
  const requestTimes = new Map();
  for (const file of files) await scan(file, turns, seen, errors, allowIncompleteUsage, requestTimes);
  // Seconds since a different transcript (another session) last sent a request, or null if none had.
  const otherSessionSeconds = (turn) => {
    if (turn.firstAt == null) return undefined;
    let latest = -Infinity;
    for (const [file, times] of requestTimes) {
      if (file !== turn.file) for (const t of times) if (t < turn.firstAt && t > latest) latest = t;
    }
    return latest === -Infinity ? null : Math.round((turn.firstAt - latest) / 1000);
  };
  const rows = [...turns.values()].map(turn => {
    const row = { ...turn, otherSessionSeconds: otherSessionSeconds(turn) };
    if (row.otherSessionSeconds === undefined) delete row.otherSessionSeconds;
    delete row.cwd;
    delete row.start;
    delete row.end;
    delete row.firstAt;
    delete row.file;
    if (!row.requests) row.excluded ??= "no matching usage";
    return row;
  });
  return { rows, checks, errors };
}

function countBy(rows, key) {
  const out = {};
  for (const r of rows) out[key(r)] = (out[key(r)] ?? 0) + 1;
  return out;
}

export function summarize(sample) {
  const valid = sample.rows.filter(r => !r.excluded);
  const first = new Map();
  for (const check of sample.checks) if (!first.has(check.issue)) first.set(check.issue, check.status);
  const verdicts = [...first.values()].filter(v => v === "pass" || v === "fail");
  const stats = rows => ({
    turns: rows.length, requests: total(rows, "requests"), usd: total(rows,"usd"),
    usdPerTurn: mean(rows,"usd"), firstWrite: mean(rows,"firstWrite"), firstRead: mean(rows,"firstRead"),
    write: total(rows,"write"), read: total(rows,"hit"), output: total(rows,"output"),
  });
  return {
    ...stats(valid), providers: countBy(sample.rows, r => r.provider),
    excludedReasons: countBy(sample.rows.filter(r => r.excluded), r => r.excluded),
    excluded: sample.rows.length - valid.length, invalidLines: sample.errors.invalidLines,
    shortGap: stats(valid.filter(r => r.gapSeconds != null && r.gapSeconds >= 0 && r.gapSeconds < 3600)),
    longGap: stats(valid.filter(r => r.gapSeconds >= 3600)),
    unknownGap: valid.filter(r => r.gapSeconds == null || r.gapSeconds < 0).length,
    firstPass: verdicts.filter(v => v === "pass").length, firstVerdicts: verdicts.length,
    firstUnresolved: first.size - verdicts.length, verifierFails: sample.checks.filter(c => c.status === "fail").length,
    followups: sample.rows.filter(r => ["revise","ci-fix","review-fix"].includes(r.phase)).length,
  };
}

// Balance the historical sample to the observed mix without replaying any turn.
function groups(rows) {
  const issues = new Set(), result = new Map();
  for (const r of rows) {
    const position = issues.has(r.issue) ? "later" : "first";
    issues.add(r.issue);
    if (r.excluded || r.gapSeconds == null || r.gapSeconds < 0) continue;
    const key = [r.provider ?? "claude", r.phase, r.model, r.effort, position, r.gapSeconds < 3600 ? "<1h" : ">=1h"].join("/");
    if (!result.has(key)) result.set(key, []);
    result.get(key).push(r);
  }
  return result;
}

export function compare(before, after) {
  const reference = groups(before.rows), matches = [];
  for (const [key, rows] of groups(after.rows)) {
    const base = reference.get(key);
    if (!base) continue;
    matches.push({ key, baselineTurns: base.length, turns: rows.length,
      baseWrite: mean(base, "firstWrite"), observedWrite: mean(rows, "firstWrite"),
      baseCost: mean(base, "usd"), observedCost: mean(rows, "usd") });
  }
  const matched = total(matches, "turns");
  const weighted = key => matched ? matches.reduce((n, m) => n + m.turns * m[key], 0) / matched : null;
  const delta = (a, b) => weighted(a) ? 100 * (weighted(b) / weighted(a) - 1) : null;
  return { matched, unmatched: after.rows.length - matched, matches,
    firstWriteChangePercent: delta("baseWrite", "observedWrite"),
    costPerTurnChangePercent: delta("baseCost", "observedCost") };
}

function display(name, s) {
  const fmt = n => n == null ? "—" : n.toFixed(3);
  console.log(name, s.turns, "turns,", s.requests, "requests,", fmt(s.usd), "USD equivalent,", fmt(s.usdPerTurn), "USD/turn");
  for (const [label, group] of [["<1h", s.shortGap], [">=1h", s.longGap]]) {
    console.log(" ", label, group.turns, "turns, mean initial cache write/read", fmt(group.firstWrite), fmt(group.firstRead));
  }
  console.log("  first verifier passes", s.firstPass, "/", s.firstVerdicts, "unresolved", s.firstUnresolved,
    "fail verdicts", s.verifierFails, "follow-ups", s.followups);
  console.log("  providers", JSON.stringify(s.providers), "exclusions", JSON.stringify(s.excludedReasons));
  console.log("  excluded", s.excluded, "unknown gaps", s.unknownGap, "invalid lines", s.invalidLines);
}

export function experimentFolder(root, name) {
  const base = path.join(root, ".apm", "context-experiment");
  if (name === undefined) return base;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) throw Error("Expected a short lowercase experiment name");
  return path.join(base, "studies", name);
}

// Commits of the current branch since `since`, one read-only local `git log` call. null when git or the history is
// unavailable: the revert guardrail then has no data.
export function gitCommits(cwd, since) {
  try {
    const out = execFileSync("git", ["log", `--since=${new Date(since).toISOString()}`, "--format=%H%x1f%cI%x1f%s%x1f%b%x1e"],
      { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\x1e").map((c) => c.replace(/^\n/, "")).filter(Boolean).map((c) => {
      const [sha, at, subject, body] = c.split("\x1f");
      return { sha, at, subject, body };
    });
  } catch {
    return null;
  }
}

const num = (n, digits = 2) => n == null ? "—" : n.toFixed(digits);
const share = ({ num: n, den }) => n == null ? `manual/${den}` : `${n}/${den}`;

function displayRules(report) {
  console.log(`Handover rules experiment · ${report.asOf} · ${report.followUpHours}-hour follow-up per issue`);
  const { arms, target, h1, guardrails, early } = report;
  console.log(`Target: ${target.perArm} mature issues in each arm (control ${target.arms.control}, treatment ${target.arms.treatment})`);
  console.log(target.reached ? "Every arm has reached the target." : "Not every arm has reached the target. Looks are descriptive only.");
  console.log(`Early adoption: ${num(early.days, 1)}/${early.minDays} days, mature control ${arms.control.mature}/${early.minMature} treatment ${arms.treatment.mature}/${early.minMature}, z ${num(h1.z)} (needs < ${early.zLimit}, confidence 99.7%) → ${early.ready ? "conditions met" : "not met"}; check each breach by hand`);
  for (const warning of report.warnings) console.log(`WARNING: ${warning}`);
  console.table(Object.fromEntries(Object.entries(arms).map(([arm, a]) => [arm, {
    enrolled: a.enrolled, mature: a.mature, pending: a.pending, mixed: a.mixed, merged: a.merged,
    failsPerIssue: num(a.failsPerIssue), failsSd: num(a.failsSd), firstVerifier: `${a.firstPass}/${a.firstVerdicts}`,
  }])));
  console.log(`H1 ${h1.measure}: difference ${num(h1.difference)}, z ${num(h1.z)} (adopt at the target only at z < -1.96, confidence 95%; early only at z < -3, confidence 99.7%)`);
  console.log("Verifier fail causes");
  console.table(Object.fromEntries(Object.entries(arms).map(([arm, a]) => [arm, a.causes])));
  console.log("Guardrails (numerator/denominator; change is treatment against control)");
  console.table(Object.fromEntries(Object.entries(guardrails).map(([name, g]) => [name, g.manual
    ? { control: "—", treatment: share(g.treatment), change: "manual", breach: "manual" }
    : { control: share(g.control), treatment: share(g.treatment), change: g.changePercent == null ? "—" : `${g.changePercent.toFixed(0)}%`, breach: g.breach ? "BREACH" : "no" }])));
  console.log("Reviewer findings open at merge is a local proxy. False block has no local source: check it by hand.");
  console.log(report.breaches.length ? `Breaches: ${report.breaches.join(", ")}` : "Breaches: none");
  console.log(`Cost sample: ${report.usage.excludedTurns} excluded turns, ${report.usage.invalidLines} malformed transcript lines`);
}

async function main(args) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    name: { type: "string" }, "allow-excluded": { type: "boolean" }, since: { type: "string" }, json: { type: "boolean" },
  } });
  const [action, profile, from, to, since] = positionals;
  const root = process.cwd(), state = statePath(root);
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
  if (action === "handover") {
    if (positionals.length !== 1 || values.name !== undefined || values["allow-excluded"]) {
      throw Error("Use handover [--since DATE] [--json]");
    }
    const now = Date.now(), start = parseSince(values.since ?? "all", now);
    const runs = listRuns(state);
    const costRuns = runs.filter((r) => r.role === "implementer" && (r.handoverExperiment || r.promptLayoutExperiment) &&
      Date.parse(r.times?.started) >= start);
    const sample = await collectRunSample(costRuns, projects, new Date(now).toISOString(), { allowIncompleteUsage: true });
    const report = handoverReport(runs, readEvents(state, { kind: "merged", since: start }), sample.rows, { since: start, now });
    report.usage = { excludedTurns: sample.rows.filter((r) => r.excluded).length, invalidLines: sample.errors.invalidLines };
    if (values.json) return console.log(JSON.stringify(report, null, 2));
    console.log(`Handover and prompt layout experiments · ${report.asOf} · ${report.followUpHours}-hour follow-up per issue`);
    console.log(`Target: ${report.target.perCell} mature issues in each cell`);
    for (const [cell, n] of Object.entries(report.target.cells)) console.log(`  ${cell}: ${n}/${report.target.perCell} mature`);
    console.log(report.target.reached ? "Every cell has reached the target." : "Not every cell has reached the target. Looks are descriptive only.");
    const pair = (m, med) => `${m?.toFixed(0) ?? "—"} / ${med?.toFixed(0) ?? "—"}`;
    const displayBands = (arms, label, keys) => {
      const rows = {};
      for (const [arm, row] of Object.entries(arms)) {
        for (const [kind, bands] of [["initial", row[keys[0]]], ["followup", row[keys[1]]]]) {
          for (const [band, b] of Object.entries(bands)) {
            if (!b.turns) continue;
            rows[`${arm} · ${kind} · ${band}`] = {
              turns: b.turns, writeMeanMedian: pair(b.meanWrite, b.medianWrite), readMeanMedian: pair(b.meanRead, b.medianRead),
            };
          }
        }
      }
      if (Object.keys(rows).length) {
        console.log(label);
        console.table(rows);
      }
    };
    const displayArms = (arms) => {
      displayArmRows(arms);
      displayBands(arms, "Gap band", ["initialCacheBands", "followupCacheBands"]);
      displayBands(arms, "Concurrent session band", ["initialSessionBands", "followupSessionBands"]);
    };
    const displayArmRows = (arms) => console.table(Object.fromEntries(Object.entries(arms).map(([arm, row]) => [arm, {
      enrolled: row.enrolled, pending: row.pending, mature: row.mature, mixed: row.mixed, merged: row.merged,
      revisePerIssue: row.revisePerIssue?.toFixed(2) ?? "—",
      handoverRevisesPerIssue: row.handoverRevisesPerIssue?.toFixed(2) ?? "—",
      handoverRevisesSd: row.handoverRevisesSd?.toFixed(2) ?? "—",
      firstVerifier: `${row.firstPass}/${row.firstVerdicts}`,
      meanMergeHours: row.hoursToMerge?.toFixed(1) ?? "—",
      usdPerMergedPr: row.implementerUsdPerMergedPr?.toFixed(2) ?? "—",
      costCoverage: `${row.completeCostPrs}/${row.merged}`,
      initialCacheTurns: row.measuredCacheTurns,
      firstWriteMeanMedian: pair(row.meanFirstWriteTokens, row.medianFirstWriteTokens),
      firstReadMeanMedian: pair(row.meanFirstReadTokens, row.medianFirstReadTokens),
      followupCacheTurns: row.measuredFollowupCacheTurns,
      followupWriteMeanMedian: pair(row.meanFollowupWriteTokens, row.medianFollowupWriteTokens),
      followupReadMeanMedian: pair(row.meanFollowupReadTokens, row.medianFollowupReadTokens),
    }])));
    console.log("Cache figures show mean / median tokens. Bands split turns by the gap before them: <1h, >=1h, unknown.");
    console.log("Concurrent session bands split turns by the time since another session last sent a request: <5m, 5m-1h, >=1h, none. They are a stratum, not a cache prediction.");
    console.log("The initial first request is mostly the provider's own prompt, so it may not separate the arms.");
    const displayVersions = (arms) => console.table(Object.fromEntries(Object.entries(arms).map(([arm, row]) =>
      [arm, Object.fromEntries(Object.entries(row.versions).map(([key, list]) => [key, list.join(", ") || "—"]))])));
    for (const warning of report.warnings) console.log(`WARNING: ${warning}`);
    console.log("Handover assignment");
    displayArms(report.arms);
    displayVersions(report.arms);
    console.log("Prompt layout assignment");
    displayArms(report.layoutArms);
    displayVersions(report.layoutArms);
    const showCells = ({ cells, effects }) => {
      if (!Object.values(cells).some((row) => row.enrolled)) return false;
      console.log("Handover / layout");
      displayArms(cells);
      if (Object.values(effects).some((row) => row.preflight != null)) {
        console.log("Effects with equal weight per cell (treatment minus control)");
        console.table(Object.fromEntries(Object.entries(effects).map(([key, row]) =>
          [key, Object.fromEntries(Object.entries(row).map(([name, value]) => [name, value?.toFixed(3) ?? "—"]))])));
      }
      return true;
    };
    showCells(report);
    for (const { configuration, ...group } of report.strata) {
      console.log(configuration.map((v) => v ?? "default").join(" / "));
      if (!showCells(group)) displayArms(Object.values(group.arms).some((row) => row.enrolled) ? group.arms : group.layoutArms);
    }
    console.log(`Cost sample: ${report.usage.excludedTurns} excluded turns, ${report.usage.invalidLines} malformed transcript lines`);
    return;
  }
  if (action === "rules") {
    if (positionals.length !== 1 || values.name !== undefined || values["allow-excluded"]) throw Error("Use rules [--since DATE] [--json]");
    const now = Date.now(), start = parseSince(values.since ?? "all", now);
    const runs = listRuns(state);
    const costRuns = runs.filter((r) => r.role === "implementer" && r.handoverRulesExperiment && Date.parse(r.times?.started) >= start);
    const sample = await collectRunSample(costRuns, projects, new Date(now).toISOString(), { allowIncompleteUsage: true });
    const report = rulesReport(runs, {
      events: readEvents(state, { since: start }), usage: sample.rows, decisions: readRecords(state, DECISIONS),
      commits: gitCommits(root, start), since: start, now,
    });
    report.usage = { excludedTurns: sample.rows.filter((r) => r.excluded).length, invalidLines: sample.errors.invalidLines };
    if (values.json) return console.log(JSON.stringify(report, null, 2));
    displayRules(report);
    return;
  }
  if (values.since !== undefined || values.json) throw Error("--since and --json are for handover and rules reports");
  if (positionals.length !== (action === "init" ? 5 : 1)) throw Error("Expected init PROFILE FROM TO SINCE or report, optionally with --name NAME");
  const folder = experimentFolder(root, values.name);
  const baseline = path.join(folder, "baseline.json");
  const get = (p, a, b) => collect(path.join(state, "runs"), projects, p, a, b);
  if (action === "init") {
    if (!profile || !(Date.parse(to) <= Date.parse(since))) throw Error("Expected profile, baseline start, end and next start");
    const sample = await get(profile, from, to);
    const stats = summarize(sample);
    if (!(stats.turns || (values["allow-excluded"] && sample.rows.length)) || stats.invalidLines || (stats.excluded && !values["allow-excluded"]))
      throw Error("Incomplete baseline, check dates and local transcripts, or pass --allow-excluded to keep the counted exclusions");
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    fs.writeFileSync(baseline, JSON.stringify({ sample, stats, since }, null, 2), { flag: "wx", mode: 0o600 });
    display("Baseline", stats);
  } else if (action === "report") {
    if (!fs.existsSync(baseline)) throw Error("No baseline here. Run init first with the same experiment name.");
    const saved = read(baseline);
    display("Baseline", saved.stats);
    const now = new Date().toISOString();
    if (Date.parse(now) <= Date.parse(saved.since)) return console.log("Waiting until", saved.since);
    const sample = await get(saved.sample.profile, saved.since, now);
    const stats = summarize(sample);
    const comparison = compare(saved.sample, sample);
    writeJson(path.join(folder, "comparison.json"), { sample, stats, baseline: saved.stats, comparison });
    display("Observation", stats);
    if (!stats.turns) return console.log("Waiting for completed implementer turns.");
    const percent = n => n == null ? "—" : n.toFixed(1) + "%";
    console.log("Matched", comparison.matched, "unmatched", comparison.unmatched,
      "initial write change", percent(comparison.firstWriteChangePercent),
      "cost/turn change", percent(comparison.costPerTurnChangePercent));
    console.table(comparison.matches);
  } else throw Error("Use init PROFILE FROM TO SINCE or report (see docs/development.md#measuring-claude-implementer-context-costs)");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
