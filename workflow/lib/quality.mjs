// Inner-loop quality metrics (workflow/spec/report.md, "Quality metrics"). Computed from GitHub data only (merged PRs,
// their bodies and comments, issues), so a repository in any language gets the same numbers. The pure functions do no
// I/O; `readQualityInputs` is the one GitHub read, behind `apm-flow stats --quality`.

import { CHECK_KINDS, checkCell, parseCorrections } from "./corrections.mjs";
import { extractReport, trustedReport } from "./report.mjs";
import { utcDay } from "../../shared/helpers.mjs";

export const FAIL_AREAS = ["corrections", "reviewer findings", "self-review", "screenshots", "local tests", "verifier memory", "plan/AC", "maintainer comment"];
// First match wins, most specific first. Anything else is "other".
const AREA_PATTERNS = [
  ["corrections", /\b(corrections?|check cell)\b/i],
  ["reviewer findings", /\b(reviewers?|findings?)\b/i],
  ["self-review", /\b(self-review|ponytail)\b/i],
  ["screenshots", /\b(screenshots?|figma|pr-assets)\b/i],
  ["local tests", /\b(local (tests?|checks?)|npm (run )?test|typecheck)\b/i],
  ["verifier memory", /\b(verifier )?memory\b/i],
  ["plan/AC", /\b(AC-?\d+|acceptance criteri\w+|non-goals?|deviations?|plan)\b/i],
  ["maintainer comment", /\bmaintainer\b/i],
];
// Backticked spans and path-like words (they name files and lines) are dropped first, so a file called memory.mjs or
// corrections.mjs does not decide the area; the patterns match whole words.
const prose = (text) => String(text).replace(/`[^`]*`/g, " ").replace(/\S*[/\\]\S*|\S+\.(?:mjs|cjs|js|ts|tsx|md|json|ya?ml|py|go|rs|java):?\d*/g, " ");
export const failArea = (text) => AREA_PATTERNS.find(([, re]) => re.test(prose(text)))?.[0] ?? "other";

const REVERT_BODY = /(^|\n)\s*Reverts\s+#\d+|This reverts commit/i;
export const isRevert = (pr) => /^\s*(\[[^\]]*\]\s*)?Revert\b/i.test(pr.title || "") || REVERT_BODY.test(pr.body || "");

// `Regression of #<n>` or `Regressed by #<n>`: in the title anywhere, in the body at the start of a line.
export function regressionOf(issue) {
  const t = /Regress(?:ion of|ed by)\s+#(\d+)/i.exec(issue.title || "");
  const b = /(?:^|\n)[ \t>*-]*Regress(?:ion of|ed by)\s+#(\d+)/i.exec(issue.body || "");
  const n = t?.[1] ?? b?.[1];
  return n ? Number(n) : null;
}

// The "### Blocking" items of a verifier report: list lines until the next heading.
export function blockingItems(text) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => /^#{1,6}\s*Blocking\b/i.test(l));
  if (at < 0) return [];
  const items = [];
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,6}\s/.test(l) || /^```/.test(l)) break;
    const m = /^\s*(?:[-*]|\d+[.)])\s+(.*\S)/.exec(l);
    if (m) items.push(m[1]);
    else if (items.length && /^\s{2,}\S/.test(l)) items[items.length - 1] += ` ${l.trim()}`;
  }
  return items.filter((i) => !/^none\b/i.test(i));
}

const fromKind = (cell) => (/verifier/i.test(cell || "") ? "verifier fail" : "maintainer comment");
const cellKind = (cell) => String(cell || "").replace(/[`*_]/g, "").trim().split(":")[0].trim().toLowerCase();

// prs: merged PRs { number, title, body, mergedAt, closingIssuesReferences: [{ number }], comments: [{ body, at, login, bot }] }.
// issues: issues that may carry a regression line { number, title, body }. since: ms or null. config: maintainers/identity/appSlug.
export function qualityStats({ prs = [], issues = [], since = null, truncated = false, config = { maintainers: [], identity: "human", appSlug: "" } }) {
  const merged = prs.filter((p) => p.mergedAt && (since === null || Date.parse(p.mergedAt) >= since));
  const mergedNumbers = new Set(merged.map((p) => p.number));
  const escaped = issues.map((i) => ({ issue: i.number, pr: regressionOf(i) })).filter((e) => e.pr !== null && mergedNumbers.has(e.pr));
  // A hotfix closes an issue with a regression line whatever the regressed PR's merge date: a short window must still
  // count today's fix of a bug that escaped from an older PR. Escaped bugs keep the window check.
  const regressionIssues = new Set(issues.filter((i) => regressionOf(i) !== null).map((i) => i.number));
  const reverts = merged.filter(isRevert).map((p) => p.number);
  const hotfixes = merged.filter((p) => (p.closingIssuesReferences || []).some((r) => regressionIssues.has(r.number))).map((p) => p.number);

  const byKind = { "maintainer comment": 0, "verifier fail": 0, "reviewer finding": 0 };
  const checkKinds = Object.fromEntries(CHECK_KINDS.map((k) => [k, 0]));
  let named = 0;
  let none = 0;
  for (const p of merged) {
    for (const t of parseCorrections(p.body)) {
      const check = t.header ? t.header.indexOf("check") : -1;
      const from = t.header ? t.header.indexOf("from") : -1;
      for (const r of t.rows) {
        byKind[t.table === "Reviewer findings" ? "reviewer finding" : fromKind(r[from])] += 1;
        const cell = check >= 0 ? r[check] : "";
        const kind = cellKind(cell);
        if (check >= 0 && !checkCell(cell) && CHECK_KINDS.includes(kind)) {
          named += 1;
          checkKinds[kind] += 1;
        } else if (kind === "none") none += 1;
      }
    }
  }
  const total = Object.values(byKind).reduce((a, b) => a + b, 0);

  const failReasons = Object.fromEntries([...FAIL_AREAS, "other"].map((a) => [a, 0]));
  let failReports = 0;
  for (const p of merged) {
    for (const c of p.comments || []) {
      if (!trustedReport(c, config)) continue;
      const { report } = extractReport(c.body, { lenient: true });
      if (report?.role !== "verifier" || report.status !== "fail") continue;
      failReports += 1;
      for (const item of blockingItems(c.body)) failReasons[failArea(item)] += 1;
    }
  }

  const n = merged.length;
  return {
    mergedPrs: n,
    truncated: Boolean(truncated),
    reverts: reverts.length,
    hotfixes: hotfixes.length,
    hotfixesAndRevertsPerPr: n ? Number(((hotfixes.length + reverts.length) / n).toFixed(3)) : null,
    escapedBugs: escaped.length,
    corrections: { total, byKind, named, none, namedShare: total ? Number((named / total).toFixed(3)) : null, checkKinds },
    verifierFails: { reports: failReports, reasons: failReasons },
  };
}

const pct = (x) => (x === null ? "n/a" : `${Math.round(x * 100)}%`);
export function formatQuality(q) {
  const c = q.corrections;
  const lines = [
    "",
    "Inner-loop quality (merged PRs in the window)",
    ...(q.truncated ? ["  WARNING: the read reached --limit, so some PRs or issues are missing; raise --limit"] : []),
    `  merged PRs ${q.mergedPrs} · reverts ${q.reverts} · hotfixes ${q.hotfixes} · hotfixes+reverts per PR ${q.hotfixesAndRevertsPerPr ?? "n/a"} · escaped bugs ${q.escapedBugs}`,
    `  corrections ${c.total}: ${Object.entries(c.byKind).map(([k, v]) => `${k} ${v}`).join(", ")}`,
    `  closed with a named check ${c.named}/${c.total} (${pct(c.namedShare)}): ${Object.entries(c.checkKinds).map(([k, v]) => `${k} ${v}`).join(", ")}; none ${c.none}`,
    `  verifier fails ${q.verifierFails.reports}: ${Object.entries(q.verifierFails.reasons).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(", ") || "no blocking items"}`,
  ];
  return lines.join("\n");
}

// The GitHub read: merged PRs (with bodies, closing references and comments) and issues that name a regression.
// `gh` is makeGh()'s object. Reads at most `limit` PRs merged from `since` (ms) on; gh lists them by creation time, not
// merge time, so a list that reaches `limit` is cut at an arbitrary point and is reported as `truncated`.
// `gh pr list` returns only the first 100 comments of a PR: a PR that reaches that has its comments re-read by REST.
export const PR_LIST_COMMENTS = 100;
export function readQualityInputs(gh, { since = null, limit = 200, appSlug = "" } = {}) {
  const args = ["pr", "list", "--state", "merged", "--limit", String(limit), "--json", "number,title,body,mergedAt,closingIssuesReferences,comments"];
  if (since !== null) args.push("--search", `merged:>=${utcDay(since)}`);
  const listed = gh.json(...args) || [];
  const prs = listed.map((p) => ({
    ...p,
    comments: (p.comments || []).length >= PR_LIST_COMMENTS ? gh.issueItems(p.number) : (p.comments || []).map((c) => {
      const raw = c.author?.login || "";
      const name = raw.replace(/^app\//, "").replace(/\[bot\]$/, "");
      // gh lists an App's login without "[bot]" in some outputs, so the configured slug counts as the bot too.
      const bot = raw !== name || (Boolean(appSlug) && name.toLowerCase() === appSlug.toLowerCase());
      return { body: c.body || "", at: c.createdAt || "", login: bot ? `${name}[bot]` : name, bot };
    }),
  }));
  const issues = gh.json("issue", "list", "--state", "all", "--limit", String(limit), "--search", '"Regression of" OR "Regressed by" in:title,body', "--json", "number,title,body") || [];
  return { prs, issues, truncated: listed.length >= limit || issues.length >= limit };
}
