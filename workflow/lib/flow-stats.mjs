// Flow numbers for `apm-flow stats --flow`: how many implementer turns each PR took, how long its first handover waited
// for a verifier, and how many handovers no verifier ran on. Computed from the engine's run registry only (no GitHub read).
// A handover is an implementer run that reported `awaiting-approval`; a verifier "ran on" it when one started for the same PR
// after the handover and before the next handover (a later handover replaced the head).
// A handover that planned reviewers take (a reviewer run for the same PR started after it and before the next handover) is
// "reviewed": the engine sends that head to the reviewers, not to a verifier. It is not "unverified", it leaves the
// denominator of the share, and the wait to the verifier starts at the first handover that no reviewer took.

const TURN_KINDS = ["implement", "revise", "review-fix", "sync-main", "ci-fix"];
const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const handoverAt = (r) => ms(r.times?.reported ?? r.times?.ended ?? r.times?.updated);
// The PR of a reviewer run, as the engine reads it (reviews.mjs reviewerPrOf; not imported: that module pulls in the engine).
const reviewerPr = (r) => r.ref?.pr ?? r.pr ?? /^review:pr-(\d+):\d+:\d+$/.exec(r.startedBy?.cause ?? r.cause ?? "")?.[1] ?? null;

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const startsOf = (runs) => runs.map((r) => ms(r.times?.started ?? r.times?.admitted)).filter(Number.isFinite).sort((a, b) => a - b);

// One PR's flow numbers, or null when it has no handover on or after `since`.
function prFlow(p, since) {
  const handovers = p.impl.filter((r) => r.result?.status === "awaiting-approval" && Number.isFinite(handoverAt(r))).map(handoverAt).sort((a, b) => a - b);
  if (!handovers.length || handovers[0] < since) return null;
  const starts = startsOf(p.ver);
  const revStarts = startsOf(p.rev);
  const inWindow = (times, h, i) => times.some((t) => t >= h && (i + 1 >= handovers.length || t < handovers[i + 1]));
  const reviewedAt = handovers.map((h, i) => inWindow(revStarts, h, i));
  const base = handovers[reviewedAt.indexOf(false)];
  const firstStart = base == null ? undefined : starts.find((t) => t >= base);
  return {
    pr: p.pr, issue: p.issue, turns: Object.fromEntries(TURN_KINDS.map((k) => [k, p.impl.filter((r) => r.phase === k).length])),
    implementerTurns: p.impl.length, handovers: handovers.length, reviewed: reviewedAt.filter(Boolean).length,
    unverified: handovers.filter((h, i) => !reviewedAt[i] && !inWindow(starts, h, i)).length,
    firstHandoverToVerifierMin: firstStart == null ? null : Number(((firstStart - base) / 60_000).toFixed(1)),
  };
}

// runs: the registry's run records. since: epoch ms (0 = all): only PRs whose first handover is on or after it count.
export function flowStats(runs, { since = 0 } = {}) {
  const byPr = new Map();
  for (const r of runs) {
    if (!["implementer", "verifier", "reviewer"].includes(r.role)) continue;
    const pr = r.role === "reviewer" ? Number(reviewerPr(r)) : r.ref?.pr;
    if (!pr) continue;
    if (!byPr.has(pr)) byPr.set(pr, { pr, issue: r.ref?.issue ?? null, impl: [], ver: [], rev: [] });
    byPr.get(pr).issue ??= r.ref?.issue ?? null;
    byPr.get(pr)[{ implementer: "impl", verifier: "ver", reviewer: "rev" }[r.role]].push(r);
  }
  const prs = [...byPr.values()].map((p) => prFlow(p, since)).filter(Boolean);
  prs.sort((a, b) => a.pr - b.pr);
  const waits = prs.map((p) => p.firstHandoverToVerifierMin).filter((v) => v != null);
  const handovers = prs.reduce((n, p) => n + p.handovers, 0);
  const unverified = prs.reduce((n, p) => n + p.unverified, 0);
  const reviewed = prs.reduce((n, p) => n + p.reviewed, 0);
  const takeable = handovers - reviewed;
  const totals = {
    prs: prs.length,
    implementerTurns: prs.reduce((n, p) => n + p.implementerTurns, 0),
    turnsByKind: Object.fromEntries(TURN_KINDS.map((k) => [k, prs.reduce((n, p) => n + p.turns[k], 0)])),
    turnsPerPr: prs.length ? Number((prs.reduce((n, p) => n + p.implementerTurns, 0) / prs.length).toFixed(2)) : null,
    firstHandoverToVerifierMin: { n: waits.length, p50: percentile(waits, 50), p90: percentile(waits, 90) },
    handovers, reviewed, unverified, unverifiedShare: takeable ? Number((unverified / takeable).toFixed(2)) : null,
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
  const head = ["PR", "issue", ...TURN_KINDS, "handovers", "to reviewers", "no verifier", "to verifier (min)"];
  const rows = prs.map((p) => [`#${p.pr}`, p.issue ? `#${p.issue}` : "-", ...TURN_KINDS.map((k) => String(p.turns[k])), String(p.handovers), String(p.reviewed), String(p.unverified), p.firstHandoverToVerifierMin == null ? "-" : String(p.firstHandoverToVerifierMin)]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd();
  return [
    line(head), ...rows.map(line), "",
    `${since ? `Since ${new Date(since).toISOString().slice(0, 16).replace("T", " ")}Z` : "All time"}; ${t.prs} PR(s), ${t.implementerTurns} implementer turn(s) (${t.turnsPerPr} per PR: ${TURN_KINDS.map((k) => `${t.turnsByKind[k]} ${k}`).join(", ")}).`,
    `First handover to first verifier start: p50 ${w.p50 ?? "-"} min, p90 ${w.p90 ?? "-"} min (${w.n} PR(s)).`,
    `Handovers no verifier ran on: ${t.unverified} of ${t.handovers - t.reviewed} (${pct(t.unverifiedShare)}); ${t.reviewed} went to reviewers first.`,
  ].join("\n");
}
