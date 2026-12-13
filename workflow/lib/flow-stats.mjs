// Flow numbers for `apm-flow stats --flow`: how many implementer turns each PR took, how long its first handover waited
// for a verifier, and how many handovers no verifier ran on. Computed from the engine's run registry only (no GitHub read).
// A handover is an implementer run that reported `awaiting-approval`; a verifier "ran on" it when one started for the same PR
// after the handover and before the next handover (a later handover replaced the head).

const TURN_KINDS = ["implement", "revise", "review-fix", "sync-main", "ci-fix"];
const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const handoverAt = (r) => ms(r.times?.reported ?? r.times?.ended ?? r.times?.updated);

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

// runs: the registry's run records. since: epoch ms (0 = all): only PRs whose first handover is on or after it count.
export function flowStats(runs, { since = 0 } = {}) {
  const byPr = new Map();
  for (const r of runs) {
    const pr = r.ref?.pr;
    if (!pr || !["implementer", "verifier"].includes(r.role)) continue;
    if (!byPr.has(pr)) byPr.set(pr, { pr, issue: r.ref?.issue ?? null, impl: [], ver: [] });
    byPr.get(pr)[r.role === "implementer" ? "impl" : "ver"].push(r);
  }
  const prs = [];
  for (const p of byPr.values()) {
    const handovers = p.impl.filter((r) => r.result?.status === "awaiting-approval" && Number.isFinite(handoverAt(r))).map(handoverAt).sort((a, b) => a - b);
    if (!handovers.length || handovers[0] < since) continue;
    const starts = p.ver.map((r) => ms(r.times?.started ?? r.times?.admitted)).filter(Number.isFinite).sort((a, b) => a - b);
    const turns = Object.fromEntries(TURN_KINDS.map((k) => [k, p.impl.filter((r) => r.phase === k).length]));
    const firstStart = starts.find((t) => t >= handovers[0]);
    const unverified = handovers.filter((h, i) => !starts.some((t) => t >= h && (i + 1 >= handovers.length || t < handovers[i + 1]))).length;
    prs.push({
      pr: p.pr, issue: p.issue, turns, implementerTurns: p.impl.length, handovers: handovers.length, unverified,
      firstHandoverToVerifierMin: firstStart == null ? null : Number(((firstStart - handovers[0]) / 60_000).toFixed(1)),
    });
  }
  prs.sort((a, b) => a.pr - b.pr);
  const waits = prs.map((p) => p.firstHandoverToVerifierMin).filter((v) => v != null);
  const handovers = prs.reduce((n, p) => n + p.handovers, 0);
  const unverified = prs.reduce((n, p) => n + p.unverified, 0);
  const totals = {
    prs: prs.length,
    implementerTurns: prs.reduce((n, p) => n + p.implementerTurns, 0),
    turnsByKind: Object.fromEntries(TURN_KINDS.map((k) => [k, prs.reduce((n, p) => n + p.turns[k], 0)])),
    turnsPerPr: prs.length ? Number((prs.reduce((n, p) => n + p.implementerTurns, 0) / prs.length).toFixed(2)) : null,
    firstHandoverToVerifierMin: { n: waits.length, p50: percentile(waits, 50), p90: percentile(waits, 90) },
    handovers, unverified, unverifiedShare: handovers ? Number((unverified / handovers).toFixed(2)) : null,
  };
  return { prs, totals };
}

// The `stats --flow` output for the registry's runs: text, or JSON with `json`.
export function flowReport(runs, { since = 0, json = false } = {}) {
  const flow = flowStats(runs, { since });
  return json ? JSON.stringify({ since: since ? new Date(since).toISOString() : null, ...flow }, null, 2) : formatFlow(flow, { since });
}

export function formatFlow({ prs, totals }, { since = 0 } = {}) {
  if (!prs.length) return "No PR with a handover found in the run registry.";
  const t = totals;
  const w = t.firstHandoverToVerifierMin;
  const pct = (v) => (v == null ? "-" : `${Math.round(v * 100)}%`);
  const head = ["PR", "issue", ...TURN_KINDS, "handovers", "no verifier", "to verifier (min)"];
  const rows = prs.map((p) => [`#${p.pr}`, p.issue ? `#${p.issue}` : "-", ...TURN_KINDS.map((k) => String(p.turns[k])), String(p.handovers), String(p.unverified), p.firstHandoverToVerifierMin == null ? "-" : String(p.firstHandoverToVerifierMin)]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [
    line(head), ...rows.map(line), "",
    `${since ? `Since ${new Date(since).toISOString().slice(0, 16).replace("T", " ")}Z` : "All time"}; ${t.prs} PR(s), ${t.implementerTurns} implementer turn(s) (${t.turnsPerPr} per PR: ${TURN_KINDS.map((k) => `${t.turnsByKind[k]} ${k}`).join(", ")}).`,
    `First handover to first verifier start: p50 ${w.p50 ?? "-"} min, p90 ${w.p90 ?? "-"} min (${w.n} PR(s)).`,
    `Handovers no verifier ran on: ${t.unverified} of ${t.handovers} (${pct(t.unverifiedShare)}).`,
  ].join("\n");
}
