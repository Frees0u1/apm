// `npm run eva:cases -- --repo <owner/repo>`: freezes replay cases from Phase 1 output into the replay case store of one
// granted repository (workflow/spec/report.md, "Replay case store"). The first step is the gate. With no grant the command
// prints the reason and stops: it reads no input, loads no experiment module and makes no file. This file imports only
// Node built-ins and the gate. The experiment modules load through import() after a yes.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { experimentGrant } from "../../workflow/lib/eva-gate.mjs";

const USAGE =
  "usage: eva:cases --repo <owner/repo> [--report <file>] [--history <dir>] [--evidence <file>] [--max-cases <n>] [--max-bytes <n>] [--max-age-days <n>] [--prune-only]";
const VALUE_FLAGS = { "--repo": "repo", "--report": "report", "--history": "history", "--evidence": "evidence", "--max-cases": "maxCases", "--max-bytes": "maxBytes", "--max-age-days": "maxAgeDays" };
const LIMIT_KEYS = ["maxCases", "maxBytes", "maxAgeDays"];
const DEFAULT_REPORT = path.join(".apm", "eva", "report.json");
const DEFAULT_HISTORY = path.join(".apm", "eva", "history");

function parseArgs(argv) {
  const opts = { pruneOnly: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--prune-only") opts.pruneOnly = true;
    else if (VALUE_FLAGS[argv[i]] && argv[i + 1] != null) opts[VALUE_FLAGS[argv[i]]] = argv[++i];
    else throw new Error(USAGE);
  }
  if (!opts.repo) throw new Error(`--repo is required. ${USAGE}`);
  const limits = {};
  for (const k of LIMIT_KEYS) if (opts[k] != null) limits[k] = /^\d+$/.test(opts[k]) ? Number(opts[k]) : NaN;
  return { ...opts, limits };
}

// The default reader of the inputs. `kind` is "report" or "evidence" (the text of a file, null when an optional file is missing)
// or "history" (the lines of every samples/*.jsonl file, [] when the folder is missing). It is a plain read: no folder, no lock.
function readInput({ kind, path: p }) {
  if (kind !== "history") {
    try {
      return fs.readFileSync(p, "utf8");
    } catch (e) {
      if (e?.code === "ENOENT" && kind !== "report") return null;
      throw e;
    }
  }
  const dir = path.join(p, "samples");
  let names;
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort();
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  return names.flatMap((n) => fs.readFileSync(path.join(dir, n), "utf8").split("\n").filter(Boolean));
}

// The collector result of the Phase 1 report (report.json: { collectors: [{ id, result }] }).
const resultOf = (report, id) => (Array.isArray(report?.collectors) ? report.collectors.find((c) => c?.id === id)?.result : undefined);

// Reads the Phase 1 inputs and freezes them. Runs only after the gate said yes.
async function freezeInputs(opts, read) {
  const report = JSON.parse(read({ kind: "report", path: opts.report ?? DEFAULT_REPORT }));
  const evidenceText = opts.evidence ? read({ kind: "evidence", path: opts.evidence }) : null;
  const history = read({ kind: "history", path: opts.history ?? DEFAULT_HISTORY });
  const [{ freezeCases }, { parseRegressionEvidence }] = await Promise.all([import("./experiments/cases.mjs"), import("./quality.mjs")]);
  // freezeCases validates each sample and excludes an invalid one with its reason, so a bad line is passed on as null.
  const samples = history.map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  });
  return freezeCases({
    repository: opts.repo,
    environment: { node: Number(process.versions.node.split(".")[0]) },
    samples,
    failures: resultOf(report, "failures") ?? null,
    evidence: evidenceText == null ? null : parseRegressionEvidence(evidenceText),
  });
}

// Returns the exit code. Every effect comes in through the arguments, so a test can count them.
export async function main(
  argv,
  { env = process.env, now = Date.now(), signal = null, readInput: read = readInput, importStore = () => import("./experiments/case-store.mjs"), out = process.stdout, err = process.stderr } = {},
) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    err.write(`${e.message}\n`);
    return 1;
  }
  // The gate is the first step. Nothing is read, imported or written before it says yes.
  const grant = experimentGrant({ env, slug: opts.repo, capability: "replay" });
  if (!grant.allowed) {
    err.write(`eva:cases is off: ${grant.reason}\n`);
    return 1;
  }
  try {
    const store = await importStore();
    const limits = store.resolveLimits(opts.limits);
    if (opts.pruneOnly) {
      const r = store.pruneStore({ env, slug: opts.repo, now, limits, signal });
      out.write(`pruned ${r.expired} expired case(s) and ${r.scratch.length} scratch file(s)\n`);
      return 0;
    }
    const frozen = await freezeInputs(opts, read);
    const r = store.addCases({ env, slug: opts.repo, frozen, now, limits, signal });
    if (r.refused) {
      err.write(`eva:cases refused: ${r.refused}; nothing was written\n`);
      return 1;
    }
    out.write(`${r.written ? "stored" : "unchanged"}: ${r.added} added, ${r.kept} kept, ${r.expired} expired; ${frozen.counts.excluded} candidate(s) excluded\n`);
    return 0;
  } catch (e) {
    err.write(`eva:cases stopped: ${e?.message ?? e}\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const ctl = new AbortController();
  process.once("SIGINT", () => ctl.abort("cancelled"));
  main(process.argv.slice(2), { signal: ctl.signal }).then((code) => process.exit(code));
}
