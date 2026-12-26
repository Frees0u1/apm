// The pure parts of `npm run bench:tabs`: medians, the summary of the runs of one tab and the Markdown table.
// No I/O here, so test/bench-tabs.test.mjs covers them.

/** The median of a list of numbers; null for an empty list. */
export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * One tab, one side, from its runs. A run is `{ cold, warm }`, each a map from read name to
 * `{ ms } | { skipped } | { na } | { error }`. `names` are the reads that count for the tab (the shell's reads are not
 * among them). The tab time of a run is its slowest read; the result is the median over the runs.
 * `firstOf` (optional) lists reads by preference: the first content of a run is the cold time of the first of them that
 * gave one, so a side without the preferred read is timed by the next. `first` is the median, null when none gave a time.
 * A read of a run can also carry `bytes` (the UTF-8 JSON size of its answer or first event). Each entry of `reads` has
 * `bytes`, the median of the cold bytes over the runs, and the summary has `bytes`, the median over the runs of the sum of
 * the cold bytes of the tab's reads. Both are null when no run gave bytes.
 */
export function summarize(runs, names, warnings = [], firstOf = []) {
  const phase = (key) => {
    const perRun = runs.map((r) => names.flatMap((n) => (r[key]?.[n] && "ms" in r[key][n] ? [r[key][n].ms] : [])));
    const tab = median(perRun.filter((x) => x.length).map((x) => Math.max(...x)));
    const reads = names.flatMap((n) => {
      const ms = runs.flatMap((r) => (r[key]?.[n] && "ms" in r[key][n] ? [r[key][n].ms] : []));
      const bytes = runs.flatMap((r) => (typeof r[key]?.[n]?.bytes === "number" ? [r[key][n].bytes] : []));
      return ms.length ? [{ name: n, ms: median(ms), bytes: median(bytes) }] : [];
    });
    return { tab, reads };
  };
  const cold = phase("cold"), warm = phase("warm");
  const slowest = cold.reads.reduce((a, b) => (b.ms > (a?.ms ?? -1) ? b : a), null);
  // The bytes of a tab: the sum of the cold bytes of its reads in a run, the median over the runs.
  const perRunBytes = runs.flatMap((r) => {
    const xs = names.flatMap((n) => (typeof r.cold?.[n]?.bytes === "number" ? [r.cold[n].bytes] : []));
    return xs.length ? [xs.reduce((a, b) => a + b, 0)] : [];
  });
  const notes = (field) => [...new Map(names.flatMap((n) => runs.flatMap((r) => {
    const x = r.cold?.[n];
    return x && field in x ? [[n, x[field]]] : [];
  }))).entries()].map(([name, why]) => ({ name, why }));
  const firstRead = (r) => firstOf.find((n) => r.cold?.[n] && "ms" in r.cold[n]);
  const firsts = runs.flatMap((r) => { const n = firstRead(r); return n ? [r.cold[n].ms] : []; });
  const first = firstOf.length ? { ms: median(firsts), read: runs.map(firstRead).find(Boolean) ?? null } : null;
  return { cold: cold.tab, warm: warm.tab, first, slowest: slowest && { name: slowest.name, ms: slowest.ms }, bytes: median(perRunBytes), reads: cold.reads, skipped: notes("skipped"), na: notes("na"), errors: notes("error"), warnings };
}

const ms = (x) => (x === null || x === undefined ? "–" : `${Math.round(x)} ms`);
const flag = (s) => (s.skipped.length || s.na.length || s.errors.length || s.warnings?.length ? "*" : "");
const cell = (s, key) => (s ? `${ms(s[key])}${flag(s)}` : "n/a");
const delta = (a, b) => {
  if (a === null || b === null || a === undefined || b === undefined) return "–";
  const d = b - a;
  return `${d > 0 ? "+" : ""}${Math.round(d)} ms (${a ? `${d > 0 ? "+" : ""}${Math.round((d / a) * 100)}%` : "–"})`;
};
const slow = (s) => (s?.slowest ? `${s.slowest.name} ${ms(s.slowest.ms)}` : "–");

/**
 * The Markdown table. `tree` and `base` map a tab name to its summary (`base` is null without --ref). Without `base`
 * the table has one column pair; with it, before (the ref), after (the tree) and the change.
 */
export function renderTable(tabs, tree, base) {
  const rows = tabs.map((t) => {
    const a = tree[t], b = base?.[t];
    return base
      ? `| ${t} | ${cell(b, "cold")} | ${cell(a, "cold")} | ${delta(b?.cold, a?.cold)} | ${cell(b, "warm")} | ${cell(a, "warm")} | ${delta(b?.warm, a?.warm)} | ${slow(a)} |`
      : `| ${t} | ${cell(a, "cold")} | ${cell(a, "warm")} | ${slow(a)} |`;
  });
  const head = base
    ? ["| Tab | Cold before | Cold after | Cold change | Warm before | Warm after | Warm change | Slowest read (after, cold) |", "|---|---:|---:|---:|---:|---:|---:|---|"]
    : ["| Tab | Cold | Warm | Slowest read (cold) |", "|---|---:|---:|---|"];
  return [...head, ...rows].join("\n");
}

/**
 * The first content of the tabs that have one (reads.mjs FIRST_CONTENT), one line each, under the table: the read that
 * gave it and its cold time, with the ref's beside it when there is a base. Empty when no tab has one.
 */
export function renderFirst(tabs, tree, base) {
  const one = (s) => (s?.first ? `${ms(s.first.ms)} (${s.first.read ?? "no read"})` : "n/a");
  return tabs.filter((t) => tree[t]?.first).map((t) => (base
    ? `- ${t} first content (cold): ${one(base[t])} before, ${one(tree[t])} after`
    : `- ${t} first content (cold): ${one(tree[t])}`)).join("\n");
}

// Bytes: "B" below 1024, else "KB" with one decimal. null (no bytes) is "–".
const size = (x) => {
  if (x === "n/a") return x;
  if (x === null || x === undefined) return "–";
  return x < 1024 ? `${Math.round(x)} B` : `${(x / 1024).toFixed(1)} KB`;
};
const sizeDelta = (a, b) => {
  if (a === null || b === null || a === undefined || b === undefined) return "–";
  const d = b - a, plus = d > 0 ? "+" : "";
  return `${d < 0 ? "-" : plus}${size(Math.abs(d))} (${a ? `${plus}${Math.round((d / a) * 100)}%` : "–"})`;
};

/**
 * The Bytes table: per tab one total row (the sum of its reads, cold) and one row per read, labelled "answer" (an rpc) or
 * "first event" (a sub). `kindOf(name)` gives "rpc" or "sub". `tree` and `base` are as in renderTable; with `base` the table
 * has before, after and change columns. A tab or read that one side lacks is "n/a" there.
 */
export function renderBytes(tabs, tree, base, kindOf) {
  const rows = [];
  const label = (name) => (kindOf(name) === "sub" ? "first event" : "answer");
  const line = (tab, what, a, b) => rows.push(base
    ? `| ${tab} | ${what} | ${size(b)} | ${size(a)} | ${a === "n/a" || b === "n/a" ? "–" : sizeDelta(b, a)} |`
    : `| ${tab} | ${what} | ${size(a)} |`);
  for (const t of tabs) {
    const a = tree[t], b = base?.[t];
    line(t, "total", a ? a.bytes : "n/a", b ? b.bytes : "n/a");
    const names = [...new Set([...(a?.reads ?? []), ...(b?.reads ?? [])].map((r) => r.name))];
    for (const n of names) {
      const ra = a?.reads.find((r) => r.name === n), rb = b?.reads.find((r) => r.name === n);
      line(t, `${n} (${label(n)})`, ra ? ra.bytes : "n/a", rb ? rb.bytes : "n/a");
    }
  }
  const head = base
    ? ["| Tab | Read | Bytes before | Bytes after | Bytes change |", "|---|---|---:|---:|---:|"]
    : ["| Tab | Read | Bytes |", "|---|---|---:|"];
  return [...head, ...rows].join("\n");
}

/** The two header lines of the Markdown output. meta.identity names who ran the GitHub reads: "person" or "app". */
export function renderHeader(meta) {
  const who = meta.identity === "app" ? "App" : "person";
  return [
    `Tab open time, median of ${meta.runs} runs (cold: new process; warm: second open in the same process). "–" means no read of the tab finished; * marks a tab with a skipped, n/a or failed read, a failed run or another warning.`,
    `Repository ${meta.repo}; GitHub identity ${who}; machine ${meta.machine}; Node ${meta.node}; tree ${meta.tree.commit.slice(0, 8)} (apm-flow ${meta.tree.version ?? "unknown"})${meta.ref ? `; ref ${meta.ref.commit.slice(0, 8)} (apm-flow ${meta.ref.version ?? "unknown"})` : ""}.`,
  ];
}

/** The lines under the table: each skipped, n/a or failed read and each warning, so a `*` in the table has its reason. */
export function renderNotes(tabs, sides) {
  const out = [];
  for (const [label, side] of sides) {
    for (const t of tabs) {
      const s = side?.[t];
      if (!s) continue;
      for (const x of s.skipped) out.push(`- ${label} ${t} › ${x.name}: skipped (${x.why})`);
      for (const x of s.na) out.push(`- ${label} ${t} › ${x.name}: n/a (${x.why})`);
      for (const x of s.errors) out.push(`- ${label} ${t} › ${x.name}: failed (${x.why})`);
      for (const w of s.warnings ?? []) out.push(`- ${label} ${t}: ${w}`);
    }
  }
  return out.join("\n");
}
