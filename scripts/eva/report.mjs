// Eva offline report: one local command that runs the Phase 1 chain (snapshot, five sample sources, quality,
// intervention and permission measures, failure ranking and repair proposals) and writes a JSON report and a readable summary
// (workflow/spec/report.md, "Offline report"). Offline: it makes no network call, imports no engine code, writes nothing
// to the engine state directory and publishes nothing.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBudget, resolveLimits } from "./budget.mjs";
import { ciRecoveryCollector } from "./ci-recovery.mjs";
import { compareWindows } from "./compare.mjs";
import { DETECTOR_ID as COVERAGE_ID, coverageGapsCollector } from "./coverage-gaps.mjs";
import { DETECTOR_ID as DOC_LINKS_ID, docLinksCollector } from "./doc-links.mjs";
import { INPUT_KIND as ESLINT_INPUT_KIND, INPUT_VERSION as ESLINT_INPUT_VERSION, DETECTOR_ID as ESLINT_ID, createCollector as eslintCollector } from "./eslint-suppressions.mjs";
import { failuresCollector } from "./failures.mjs";
import { atomicWrite, guardWrite } from "./fsutil.mjs";
import { openHistory } from "./history.mjs";
import { interventionCollector } from "./intervention.mjs";
import { permissionsCollector } from "./permissions.mjs";
import { PROPOSALS_VERSION, COLLECTOR_ID as PROPOSALS_ID, TEMPLATE_TEXT, proposalsCollector } from "./proposals.mjs";
import { parseRegressionEvidence, qualityCollector } from "./quality.mjs";
import { INPUT as REVIEW_INPUT, DETECTOR_ID as REVIEW_ID, reviewOutcomesCollector } from "./review-outcomes.mjs";
import { DEFAULT_SCRATCH_ROOT, DEFAULT_STORE_DIR, runCollectors } from "./run.mjs";
import { SAMPLE_VERSION } from "./sample.mjs";
import { REPO, parseInstant, readSnapshot } from "./snapshot.mjs";

export const OFFLINE_REPORT_KIND = "eva.report";
export const ORIGINS = ["human", "generated", "unknown", "other"];
const LIMIT_FLAGS = { "--max-bytes": "maxBytes", "--max-file-bytes": "maxFileBytes", "--max-records": "maxRecords", "--max-elapsed-ms": "maxElapsedMs", "--max-concurrency": "maxConcurrency", "--max-output-bytes": "maxOutputBytes" };
const FLAGS = {
  "--since": "since",
  "--until": "until",
  "--state-dir": "stateDir",
  "--repo": "repo",
  "--root": "root",
  "--store-dir": "storeDir",
  "--lcov": "lcov",
  "--evidence": "evidence",
  "--open-work": "openWork",
  "--decisions": "decisions",
  "--revision": "revision",
  ...Object.fromEntries(Object.entries(LIMIT_FLAGS)),
};
const USAGE = `usage: eva:report --since <ISO> --until <ISO> [--state-dir <dir>] [--repo <owner/name>] [--root <dir>] [--store-dir <dir>] [--revision <ref>] [--lcov <file>] [--evidence <file>] [--open-work <file>] [--decisions <file>] ${Object.keys(LIMIT_FLAGS).map((f) => `[${f} n]`).join(" ")}`;
const MAX_INPUT_BYTES = 8 * 1024 * 1024;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// The sample sources. `input` is the checkpoint input of each source.
const SAMPLE_SOURCES = [
  { id: ESLINT_ID, input: { kind: ESLINT_INPUT_KIND, v: ESLINT_INPUT_VERSION } },
  { id: DOC_LINKS_ID, input: { kind: "git.tree", v: 1 } },
  { id: COVERAGE_ID, input: { kind: "eva.coverage", v: 1 } },
  { id: REVIEW_ID, input: REVIEW_INPUT },
];
// The sources that repair proposals read (workflow/spec/report.md, "Repair proposals").
const PROPOSAL_SOURCES = [ESLINT_ID, DOC_LINKS_ID, COVERAGE_ID];

// Reads a local input file as text. The size is checked first. The errors name the input, never the path.
function readLocalText(file, what, maxBytes = MAX_INPUT_BYTES) {
  const abs = path.resolve(file);
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new Error(`${what} file is missing`);
  }
  if (!st.isFile() || st.size > maxBytes) throw new Error(`${what} file is not a regular file under ${maxBytes} bytes`);
  try {
    return fs.readFileSync(abs, "utf8");
  } catch {
    throw new Error(`${what} file cannot be read`);
  }
}

function readLocalJson(file, what) {
  try {
    return JSON.parse(readLocalText(file, what));
  } catch (e) {
    if (e instanceof SyntaxError) throw new Error(`${what} file is not valid JSON`);
    throw e;
  }
}

function readLocalList(file, what) {
  const v = readLocalJson(file, what);
  if (!Array.isArray(v)) throw new Error(`${what} file must hold a JSON array`);
  return v;
}

function resolveSha(root, revision) {
  try {
    return execFileSync("git", ["rev-parse", "--verify", `${revision}^{commit}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new Error("revision does not resolve to a commit");
  }
}

// Delivery origins come from the snapshot (`merged[].origin`). A merge from before the engine wrote origins is `unknown`:
// an unknown origin is never counted as human. Repository samples are harvested by detectors and are counted apart.
function countOrigins(merged) {
  const c = Object.fromEntries(ORIGINS.map((o) => [o, 0]));
  for (const m of merged) c[["human", "generated", "unknown"].includes(m.origin) ? m.origin : "other"]++;
  return { ...c, total: merged.length };
}

// The proposals collector reads its input from the results of the collectors it depends on (ctx.results).
function dependentProposals({ repository, openWork, decisions }) {
  const dependsOn = ["failures", ...PROPOSAL_SOURCES];
  return {
    id: PROPOSALS_ID,
    version: PROPOSALS_VERSION,
    dependsOn,
    run(ctx) {
      const sources = PROPOSAL_SOURCES.map((id) => {
        const r = ctx.results[id];
        const complete = id === DOC_LINKS_ID ? r.complete === true : id === ESLINT_ID ? r.revision != null && (r.failed ?? []).length === 0 : true;
        return { id, complete, status: "ok", samples: r.samples ?? [], unknown: r.unknown };
      });
      return proposalsCollector({ repository, failures: ctx.results.failures, sources, openWork, decisions }).run(ctx);
    },
  };
}

// Runs the chain. Returns { complete, reason?, files, report?, summary? }. Writes only under `storeDir` (its `history/`)
// and the scratch directory of the harness.
export async function generateReport({
  since,
  until,
  stateDir,
  repository = "local/repo",
  root = process.cwd(),
  revision = "HEAD",
  storeDir = DEFAULT_STORE_DIR,
  scratchRoot = DEFAULT_SCRATCH_ROOT,
  lcov = null,
  evidence = null,
  openWork = [],
  decisions = [],
  limits = {},
  signal = null,
  io = {},
  historyIo = {},
} = {}) {
  if (typeof repository !== "string" || !REPO.test(repository)) throw new Error("repo must be owner/name");
  const untilMs = parseInstant(until);
  if (untilMs == null || parseInstant(since) == null) throw new Error("since and until are required ISO instants with a time zone");
  // The observation time of every sample is the end of the window, so the same window gives the same samples.
  const now = () => untilMs;
  const store = path.resolve(storeDir);
  fs.mkdirSync(store, { recursive: true });
  const sha = resolveSha(root, revision);
  const budget = createBudget(resolveLimits(limits));
  const evidenceParsed = evidence ? parseRegressionEvidence(readLocalText(evidence, "evidence", Math.min(MAX_INPUT_BYTES, budget.limits.maxFileBytes))) : null;

  const history = openHistory({ dir: path.join(store, "history"), now, io: historyIo });
  try {
    const writeIncomplete = (inc, reason) => {
      const doc = { ...inc, coverage: { ...inc.coverage, reason } };
      try {
        atomicWrite(store, "incomplete.json", `${JSON.stringify(doc, null, 2)}\n`, io);
      } catch {
        // The previous report stays; the caller still gets the original error or reason.
        return false;
      }
      return true;
    };
    const stop = (inc, reason) => {
      writeIncomplete(inc, reason);
      return { complete: false, reason, files: ["incomplete.json"] };
    };

    const snapshot = readSnapshot(stateDir, { since, until, limits, repo: repository, budget });
    const base = { v: 1, kind: OFFLINE_REPORT_KIND, snapshot: snapshot.revision, coverage: { complete: false, collectors: [] } };
    if (signal?.aborted) return stop({ ...base, kind: "eva.incomplete" }, "cancelled");

    const collectors = [
      eslintCollector({ root, revision: sha, repository, now: untilMs, limits: budget.limits }),
      docLinksCollector({ root, revision: sha, repository, now, budget, limits: budget.limits }),
      coverageGapsCollector({ repository, revision: sha, root, coverageFile: lcov, coverageRevision: sha, now }),
      reviewOutcomesCollector({ snapshot, repository }),
      ciRecoveryCollector({ snapshot }),
      qualityCollector({ snapshot, evidenceFile: evidence }),
      interventionCollector({ snapshot }),
      permissionsCollector({ snapshot }),
      failuresCollector({ snapshot, evidence: evidenceParsed, repository }),
      dependentProposals({ repository, openWork, decisions }),
    ];
    const run = await runCollectors({ snapshot, collectors, budget, storeDir: store, scratchRoot, signal, write: false });

    // A run is complete only when every collector ended ok and the snapshot is not truncated. An incomplete run commits
    // nothing to the history: it leaves the history as it was, and a rerun starts from there.
    const truncated = ["runs", "events", "decisions"].some((k) => (snapshot.coverage[k]?.truncated ?? 0) > 0);
    let reason = run.reason ?? null;
    if (!run.complete && !reason) reason = run.collectors.find((c) => c.status !== "ok")?.reason ?? "incomplete";
    if (run.complete && truncated) reason = "budget:truncated";
    if (reason) {
      const inc = run.incomplete ?? { ...base, kind: "eva.incomplete", coverage: { complete: false, collectors: run.collectors } };
      return stop(inc, reason);
    }

    // The previous window of equal length, [since - (until - since), since). It uses only the arguments, never the clock, and
    // the same budget and completeness rule. The sample sources run on the current window only.
    const sinceMs = parseInstant(since);
    const prevSince = new Date(sinceMs - (untilMs - sinceMs)).toISOString();
    const prevSnapshot = readSnapshot(stateDir, { since: prevSince, until: new Date(sinceMs).toISOString(), limits, repo: repository, budget });
    if (signal?.aborted) return stop({ ...base, kind: "eva.incomplete", snapshot: prevSnapshot.revision, window: "previous" }, "cancelled");
    const prevRun = await runCollectors({
      snapshot: prevSnapshot,
      collectors: [
        ciRecoveryCollector({ snapshot: prevSnapshot }),
        qualityCollector({ snapshot: prevSnapshot, evidenceFile: evidence }),
        interventionCollector({ snapshot: prevSnapshot }),
        permissionsCollector({ snapshot: prevSnapshot }),
        failuresCollector({ snapshot: prevSnapshot, evidence: evidenceParsed, repository }),
      ],
      budget,
      storeDir: store,
      scratchRoot,
      signal,
      write: false,
    });
    const prevTruncated = ["runs", "events", "decisions"].some((k) => (prevSnapshot.coverage[k]?.truncated ?? 0) > 0);
    let prevReason = prevRun.reason ?? null;
    if (!prevRun.complete && !prevReason) prevReason = prevRun.collectors.find((c) => c.status !== "ok")?.reason ?? "incomplete";
    if (prevRun.complete && prevTruncated) prevReason = "budget:truncated";
    if (prevReason) {
      // The file says that the previous window is the cause: its snapshot and its five collectors.
      const inc = { ...(prevRun.incomplete ?? { ...base, kind: "eva.incomplete", coverage: { complete: false, collectors: prevRun.collectors } }), snapshot: prevSnapshot.revision, window: "previous" };
      return stop(inc, prevReason);
    }
    const resultMap = (r) => Object.fromEntries(r.report.collectors.map((c) => [c.id, c.result]));
    const comparison = compareWindows(resultMap(run), resultMap(prevRun));

    const results = new Map(run.report.collectors.map((c) => [c.id, c.result]));
    const bySource = {};
    for (const src of SAMPLE_SOURCES) bySource[src.id] = (results.get(src.id)?.samples ?? []).length;
    const harvested = Object.values(bySource).reduce((a, b) => a + b, 0);
    const build = (retained) => {
      const report = {
        ...run.report,
        window: snapshot.window,
        windows: { current: snapshot.window, previous: prevSnapshot.window },
        previous: { snapshot: prevSnapshot.revision, snapshotCoverage: prevSnapshot.coverage, coverage: prevRun.report.coverage },
        comparison,
        repository,
        revision: sha,
        snapshotCoverage: snapshot.coverage,
        deliveries: { byOrigin: countOrigins(snapshot.merged) },
        samples: { harvested: { bySource, total: harvested } },
        history: { retained },
      };
      const text = `${JSON.stringify(report, null, 2)}\n`;
      return { report, text, summary: renderSummary(JSON.parse(text)) };
    };
    // The output size is checked before the history commit, so a run that is too large commits nothing. No source can retain
    // more than it holds now plus what this run harvested, so that bound gives a size that the final report does not exceed.
    const bound = {};
    for (const src of SAMPLE_SOURCES) bound[src.id] = history.samples({ source: src.id }).length + bySource[src.id];
    const sized = build(bound);
    if (!budget.outputFits(Buffer.byteLength(sized.text)) || !budget.outputFits(Buffer.byteLength(sized.summary))) {
      return stop({ ...base, kind: "eva.incomplete", coverage: { complete: false, collectors: run.collectors } }, "budget:maxOutputBytes");
    }

    // Each source commits on its own (samples first, then the checkpoint), and the store drops a sample it already has.
    const committed = {};
    try {
      for (const src of SAMPLE_SOURCES) {
        const version = String(run.collectors.find((c) => c.id === src.id).version);
        const { checkpoint } = history.checkpoint(src.id, { detector: { id: src.id, version }, sample: SAMPLE_VERSION.major, input: src.input });
        committed[src.id] = history.commit(src.id, results.get(src.id).samples ?? [], checkpoint);
      }
    } catch (e) {
      writeIncomplete({ ...base, kind: "eva.incomplete", coverage: { complete: false, collectors: run.collectors } }, "history:failed");
      throw e;
    }

    const retained = {};
    for (const src of SAMPLE_SOURCES) retained[src.id] = history.samples({ source: src.id }).length;
    const { report, text, summary } = build(retained);

    // Commit order: report.json, then summary.md. A failed summary write puts the previous report.json back.
    const reportPath = guardWrite(store, path.join(store, "report.json"));
    const prev = fs.existsSync(reportPath) ? fs.readFileSync(reportPath) : null;
    try {
      atomicWrite(store, "report.json", text, io);
      try {
        atomicWrite(store, "summary.md", summary, io);
      } catch (e) {
        if (prev) atomicWrite(store, "report.json", prev.toString("utf8"));
        else fs.rmSync(reportPath, { force: true });
        throw e;
      }
    } catch (e) {
      writeIncomplete({ ...base, kind: "eva.incomplete", coverage: { complete: false, collectors: run.collectors } }, "write:failed");
      throw e;
    }
    fs.rmSync(guardWrite(store, path.join(store, "incomplete.json")), { force: true });
    return { complete: true, files: ["report.json", "summary.md"], report, summary, committed };
  } finally {
    history.close();
  }
}

// Flattens the numbers, booleans and short IDs of one object into "key: value" lines. A list is shown by its length.
function flat(obj, prefix = "", depth = 0, out = []) {
  if (!isObject(obj)) return out;
  for (const k of Object.keys(obj).sort()) {
    const v = obj[k];
    const name = prefix ? `${prefix}.${k}` : k;
    if (Array.isArray(v)) out.push(`${name}: ${v.length} items`);
    else if (isObject(v)) {
      if (depth < 3) flat(v, name, depth + 1, out);
    } else out.push(`${name}: ${v === null ? "none" : v}`);
  }
  return out;
}

const bullets = (obj) => {
  const lines = flat(obj);
  return lines.length ? lines.map((l) => `- ${l}`) : ["- none"];
};

// One side of a comparison row: "numerator/denominator (value)", or the plain value, or "unknown" when there is none.
const sideText = (s) => {
  if (s.value == null && s.numerator == null && s.denominator == null) return "unknown";
  const v = s.value == null ? "unknown" : s.value;
  if (s.denominator == null) return `${v}`;
  return s.numerator == null ? `${v} (n=${s.denominator})` : `${s.numerator}/${s.denominator} (${v})`;
};
const changeText = (c) => (c == null ? "unknown" : c > 0 ? `+${c}` : `${c}`);
const comparisonTable = (title, rows) => {
  const L = [title, "", "| Measure | Previous | Current | Change |", "|---|---|---|---|"];
  for (const r of rows) L.push(`| ${r.measure} | ${sideText(r.previous)} | ${sideText(r.current)} | ${changeText(r.change)} |`);
  return [...L, ""];
};

const pct = (r) => (r == null ? "none" : `${Math.round(r * 1000) / 10}%`);
const num = (v) => (v == null ? "none" : `${v}`);
const withPct = (n, r) => `${num(n)} (${pct(r)})`;

// The permission section: one table for each measure, with a row for all records and a row for each value of each dimension.
// Every figure comes from the permissions result in report.json. A null figure shows "none", never 0.
function renderPermissions(pm) {
  const m = pm.measures ?? {};
  const slices = (node) => [["all", node ?? {}], ...(pm.dimensions ?? []).flatMap((dim) => Object.entries(node?.by?.[dim] ?? {}).map(([v, n]) => [`${dim}: ${v}`, n]))];
  const table = (head, node, cells) => {
    const T = [`| Slice | ${head.join(" | ")} |`, `|${"---|".repeat(head.length + 1)}`];
    for (const [label, n] of slices(node)) T.push(`| ${label} | ${cells(n).join(" | ")} |`);
    return [...T, ""];
  };
  const classes = (node) => Object.keys(node?.numerator ?? {});
  const L = ["## Permissions", ""];
  L.push(`- blind spot: ${pm.blindSpot}`);
  L.push("- denominator: broker decisions per run admitted in the window, and per admitted issue for all records. Calls that compiled rules allow never reach the broker, so no per-call denominator exists.");
  L.push(...flat(pm.counts).map((l) => `- ${l}`), "");

  const v = m.volume;
  const pai = v?.perAdmittedIssue;
  L.push("Volume:", "", `- per admitted issue: ${num(pai?.numerator)}/${num(pai?.denominator)} (${pai?.rate == null ? "none" : Math.round(pai.rate * 100) / 100})`, "");
  L.push(
    ...table(["Decisions", "Counted", "Runs", "Per run", "No run", "Run outside window", "Again"], v, (n) => [
      num(n.decisions), num(n.numerator), num(n.denominator), n.perRun == null ? "none" : `${Math.round(n.perRun * 100) / 100}`,
      num(n.exclusions?.noRun), num(n.exclusions?.runNotInWindow), num(n.exclusions?.again),
    ]),
  );
  const o = m.outcomes;
  L.push("Outcomes:", "", ...table(["Decisions", ...classes(o)], o, (n) => [num(n.denominator), ...classes(o).map((k) => withPct(n.numerator?.[k], n.rates?.[k]))]));
  const a = m.asks;
  const ms = (x) => (x == null ? "none" : `${Math.round(x)}`);
  L.push(
    "Asks (settled by):", "",
    ...table(["Asks", ...classes(a), "Wait median ms", "Wait p90 ms", "Waiting share"], a, (n) => [
      num(n.coverage?.records), ...classes(a).map((k) => withPct(n.numerator?.[k], n.rates?.[k])), ms(n.waitMs?.median), ms(n.waitMs?.p90), pct(n.waitingShare?.rate),
    ]),
  );
  const d = m.denials;
  L.push("Denials by class:", "", ...table(["Denials", ...classes(d)], d, (n) => [num(n.coverage?.records), ...classes(d).map((k) => withPct(n.numerator?.[k], n.rates?.[k]))]));
  L.push("Deny compliance:", "", ...table(["Eligible denials", "Repeated", "Repeat rate", "Compliance"], m.compliance, (n) => [num(n.denominator), num(n.numerator), pct(n.rate), pct(n.compliance)]));
  const g = m.grants;
  const gaps = ["allow", "ignore", "dismissed", "open", "other"];
  L.push(
    "Grants and rule gaps:", "",
    ...table(["Answers", "Grants", "Rule gaps", ...gaps.map((k) => `Rule gap ${k}`), "Rule gaps answered"], g, (n) => [
      num(n.denominator?.answers), withPct(n.numerator?.grants, n.rates?.grants), num(n.denominator?.ruleGaps), ...gaps.map((k) => num(n.numerator?.[k])), pct(n.rates?.ruleGapsAnswered),
    ]),
  );
  const top = m.topShapes;
  const list = (items, field) => (items?.length ? items.map((x) => `- \`${x[field]}\`: ${x.count}`) : ["- none"]);
  L.push("Most asked rule keys:", "", ...list(top?.asked, "ruleKey"), "", "Most denied shapes:", "", ...list(top?.denied, "shape"), "");
  return L;
}

function renderComparison(report) {
  const c = report.comparison;
  const w = report.windows;
  const L = ["## Comparison with the previous window", ""];
  L.push(`- previous window: ${w.previous.since} to ${w.previous.until}`, `- current window: ${w.current.since} to ${w.current.until}`, "- change: current minus previous; unknown when a denominator is 0 or missing", "");
  L.push(...comparisonTable("### Quality", c.quality.rows));
  for (const [dim, values] of Object.entries(c.quality.groups)) {
    for (const [value, rows] of Object.entries(values)) L.push(...comparisonTable(`#### Quality by ${dim}: ${value}`, rows));
  }
  L.push(...comparisonTable("### Intervention", c.intervention));
  L.push(...comparisonTable("### CI recovery", c.ciRecovery));
  L.push(...comparisonTable("### Failure ranking", c.failures));
  if (c.permissions) {
    L.push(...comparisonTable("### Permissions", c.permissions.rows));
    for (const [dim, values] of Object.entries(c.permissions.groups)) {
      for (const [value, rows] of Object.entries(values)) L.push(...comparisonTable(`#### Permissions by ${dim}: ${value}`, rows));
    }
  }
  L.push("### Coverage and exclusions", "");
  for (const name of ["previous", "current"]) L.push(`- ${name}:`, ...bullets(c.coverage[name]).map((l) => `  ${l}`));
  L.push("");
  return L;
}

// Renders the summary only from the report JSON object, so each count equals the count in report.json.
// One block for each selected proposal. The text comes from the fixed TEMPLATE_TEXT table; the counts come from the proposal.
export function renderProposals(proposals) {
  const L = [];
  for (const x of proposals) {
    const shown = x.issues.slice(0, 5).map((n) => `#${n}`).join(", ");
    const more = x.issues.length > 5 ? ` and ${x.issues.length - 5} more` : "";
    L.push(
      `### ${x.kind === "diagnosis" ? "Diagnosis task" : "Repair"}: ${x.target.path ?? x.target.symbol ?? "none"}`,
      "",
      `- class: ${x.class} (${x.detector})`,
      ...(x.affected > 0 ? [`- affected issues: ${x.affected} (${shown}${more})`] : []),
      `- ${x.kind === "diagnosis" ? "task" : "change"}: ${TEMPLATE_TEXT[x.hypothesis]}`,
      `- test: ${TEMPLATE_TEXT[x.acceptance]}`,
      `- risk: ${TEMPLATE_TEXT[x.risk]}`,
      `- rollback: ${TEMPLATE_TEXT[x.rollback]}`,
      "",
    );
  }
  return L.join("\n");
}

export function renderSummary(report) {
  const res = (id) => report.collectors.find((c) => c.id === id)?.result ?? null;
  const L = [];
  L.push("# Eva offline report", "");
  L.push(`- repository: ${report.repository}`);
  L.push(`- window: ${report.window.since} to ${report.window.until}`);
  L.push(`- snapshot: ${report.snapshot}`);
  L.push(`- revision: ${report.revision}`);
  L.push(`- complete: ${report.coverage.complete}`, "");

  L.push("## Coverage", "");
  L.push("| Collector | Status | Records | Files | Bytes | Missing | Invalid | Truncated |", "|---|---|---|---|---|---|---|---|");
  for (const c of report.coverage.collectors) {
    const cv = c.coverage;
    L.push(`| ${c.id} | ${c.status} | ${cv.records} | ${cv.files} | ${cv.bytes} | ${cv.missing} | ${cv.invalid} | ${cv.truncated} |`);
  }
  L.push("", "Snapshot input:", "");
  L.push(...bullets(report.snapshotCoverage), "");

  const o = report.deliveries.byOrigin;
  L.push("## Merged deliveries by origin", "");
  L.push("| human | generated | unknown | other | total |", "|---|---|---|---|---|", `| ${o.human} | ${o.generated} | ${o.unknown} | ${o.other} | ${o.total} |`, "");
  L.push("## Harvested samples", "");
  L.push("| Source | Samples | Retained in history |", "|---|---|---|");
  for (const [id, n] of Object.entries(report.samples.harvested.bySource)) L.push(`| ${id} | ${n} | ${report.history.retained[id]} |`);
  L.push(`| all | ${report.samples.harvested.total} | ${Object.values(report.history.retained).reduce((a, b) => a + b, 0)} |`, "");

  const q = res("quality");
  L.push("## Quality", "");
  L.push("Cohort:", "", `- cohort: ${q?.cohort ?? "none"}`, "", "Outcomes:", "", ...bullets(q?.outcomes), "", "Denominators:", "", ...bullets(q?.denominators), "", "Exclusions:", "", ...bullets(q?.exclusions), "");

  for (const dim of ["origin", "size", "domain"]) {
    const g = q?.groups?.[dim];
    if (!g) continue;
    L.push(`Quality by ${dim} (unknown: ${g.coverage.unknown}):`, "", `| ${dim} | Cohort | First pass | Rework | Blocked | Abandoned | Regression |`, "|---|---|---|---|---|---|---|");
    for (const [v, t] of Object.entries(g.values)) L.push(`| ${v} | ${t.cohort} | ${pct(t.rates.firstPass)} | ${pct(t.rates.rework)} | ${pct(t.rates.blocked)} | ${pct(t.rates.abandoned)} | ${pct(t.rates.regression)} |`);
    L.push("");
  }

  const iv = res("intervention");
  L.push("## Intervention", "");
  L.push(`- admitted issues: ${iv?.decisions?.admittedIssues ?? 0}`, "", "Person required:", "", ...bullets(iv?.decisions?.personRequired), "");
  for (const dim of ["origin", "size", "domain"]) {
    const g = iv?.decisions?.groups?.[dim];
    if (!g) continue;
    L.push(`Person required by ${dim} (unknown: ${g.coverage.unknown}):`, "", `| ${dim} | Admitted issues | Person required | Per admitted issue |`, "|---|---|---|---|");
    for (const [v, t] of Object.entries(g.values)) L.push(`| ${v} | ${t.admittedIssues} | ${t.person} | ${t.perAdmittedIssue == null ? "none" : Math.round(t.perAdmittedIssue * 100) / 100} |`);
    L.push("");
  }
  L.push("Recovery:", "", ...bullets(iv?.recovery), "");

  const pm = res("permissions");
  if (pm) L.push(...renderPermissions(pm));

  const ci = res("ci-recovery");
  L.push("## CI recovery", "", ...bullets(ci?.summary), "");

  const f = res("failures");
  L.push("## Failure candidates", "");
  L.push(`- affected issues: ${f?.affectedIssues ?? 0}`, `- candidates: ${(f?.candidates ?? []).length}`, "");
  if ((f?.candidates ?? []).length) {
    L.push("| Class | Tier | Affected | Recurring | Cause |", "|---|---|---|---|---|");
    for (const c of f.candidates) L.push(`| ${c.class} | ${c.tier} | ${c.affected} | ${c.recurring} | ${c.cause} |`);
    L.push("");
  }

  if (report.comparison) L.push(...renderComparison(report));

  const p = res("proposals");
  L.push("## Proposals", "");
  L.push(`- candidates: ${p?.counts?.candidates ?? 0}`, `- selected: ${p?.counts?.selected ?? 0}`, `- excluded: ${p?.counts?.excluded ?? 0}`, `- invalid: ${p?.counts?.invalid ?? 0}`, "");
  L.push("Excluded by reason:", "", ...bullets(p?.counts?.byReason), "");
  if ((p?.proposals ?? []).length) {
    L.push(renderProposals(p.proposals));
  }
  return `${L.join("\n")}\n`;
}

export async function main(argv, { out = process.stdout, signal = null, io = {}, historyIo = {} } = {}) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = FLAGS[argv[i]];
    if (!k || argv[i + 1] == null) throw new Error(USAGE);
    opts[k] = argv[i + 1];
  }
  if (!opts.since || !opts.until) throw new Error(`--since and --until are required. ${USAGE}`);
  const limits = {};
  for (const k of Object.values(LIMIT_FLAGS)) if (opts[k] != null) limits[k] = Number(opts[k]);
  let stateDir = opts.stateDir;
  if (!stateDir) {
    // statePath() does not create the directory (stateDir() does).
    const { statePath } = await import("../../workflow/lib/state.mjs");
    stateDir = statePath(process.cwd());
  }
  const result = await generateReport({
    since: opts.since,
    until: opts.until,
    stateDir,
    repository: opts.repo ?? undefined,
    root: opts.root ?? process.cwd(),
    revision: opts.revision ?? "HEAD",
    storeDir: opts.storeDir ?? DEFAULT_STORE_DIR,
    lcov: opts.lcov ?? null,
    evidence: opts.evidence ?? null,
    openWork: opts.openWork ? readLocalList(opts.openWork, "open-work") : [],
    decisions: opts.decisions ? readLocalList(opts.decisions, "decisions") : [],
    limits,
    signal,
    io,
    historyIo,
  });
  const dir = opts.storeDir ?? DEFAULT_STORE_DIR;
  if (result.complete) out.write(`report: ${path.join(dir, "report.json")}\nsummary: ${path.join(dir, "summary.md")}\n`);
  else out.write(`incomplete (${result.reason}): ${path.join(dir, "incomplete.json")}; the previous report is unchanged\n`);
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const ctl = new AbortController();
  process.once("SIGINT", () => ctl.abort("cancelled"));
  main(process.argv.slice(2), { signal: ctl.signal })
    .then((r) => {
      if (!r.complete) process.exit(1);
    })
    .catch((e) => {
      process.stderr.write(`${e.message}\n`);
      process.exit(1);
    });
}
