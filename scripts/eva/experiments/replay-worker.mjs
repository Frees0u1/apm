// Replay detector worker (workflow/spec/report.md, "Replay runs"). replay.mjs starts it as a child process, with the clone
// as `root`, because ESLint loads the config of the repository at `base`, and that config is repository code.
// argv[2] is JSON: { detector, root, revision, repository, lcov?, target? } (`lcov` is the LCOV file of a coverage-gaps case, `target` its source path). It prints one JSON line on stdout:
// { ok, ids, classes, failed, error? }. `ids` are the sample ids found, `classes` maps each id to its class and `failed`
// lists the failure reasons that the detector reported (no path, no message).
const out = (rec) => process.stdout.write(`${JSON.stringify(rec)}\n`);

async function scan({ detector, root, revision, repository, lcov: lcovFile, target }) {
  if (detector === "doc-links") {
    const { scanLinks } = await import("../doc-links.mjs");
    const r = scanLinks({ root, revision, repository });
    if (r.revision === null) return { ok: false, error: "stale-revision" };
    if (!r.complete) return { ok: false, error: r.reason ?? "incomplete" };
    return { ok: true, samples: r.samples, failed: [] };
  }
  if (detector === "eslint-suppressions") {
    const { scanSuppressions } = await import("../eslint-suppressions.mjs");
    const r = await scanSuppressions({ root, revision, repository });
    if (r.revision === null) return { ok: false, error: "stale-revision" };
    if (r.coverage?.truncated > 0) return { ok: false, error: "incomplete" };
    return { ok: true, samples: r.samples, failed: [...new Set(r.failed.map((f) => String(f.reason)))].sort() };
  }
  if (detector === "coverage-gaps") {
    const { detectCoverageGaps, readRootFiles } = await import("../coverage-gaps.mjs");
    const fs = await import("node:fs");
    let lcov;
    try {
      lcov = fs.readFileSync(String(lcovFile), "utf8");
    } catch {
      return { ok: false, error: "detector-error" };
    }
    const { files, root: roots } = readRootFiles(root);
    // Only the file of the case counts. A complex function of it that the LCOV does not cover (no record, or lines that do not match
    // the source) is no proof that the gap is absent: the answer is detector-error, never a miss.
    const own = typeof target === "string" ? files.filter((f) => f.path === target) : files;
    const r = detectCoverageGaps({ repository, revision, files: own, coverage: { revision, lcov }, root: roots });
    if (r.unknown.notInstrumented > 0 || r.unknown.stale > 0 || r.unknown.missing > 0) return { ok: false, error: "detector-error" };
    return { ok: true, samples: r.samples, failed: [] };
  }
  return { ok: false, error: "unknown-detector" };
}

try {
  const r = await scan(JSON.parse(process.argv[2]));
  if (!r.ok) {
    out({ ok: false, ids: [], classes: {}, failed: [], error: r.error });
    process.exitCode = 1;
  } else {
    out({ ok: true, ids: r.samples.map((s) => s.id), classes: Object.fromEntries(r.samples.map((s) => [s.id, s.class])), failed: r.failed });
  }
} catch {
  out({ ok: false, ids: [], classes: {}, failed: [], error: "detector-error" });
  process.exitCode = 1;
}
