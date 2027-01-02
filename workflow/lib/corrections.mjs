// The PR body's correction tables (workflow/spec/report.md, "PR body tables"): every maintainer comment, verifier
// fail or reviewer finding a PR answers names the check that now catches that kind of mistake. Pure functions, no I/O.

import { extractReport, trustedReport } from "./report.mjs";

// The "### Blocking" items of a verifier report: top-level list lines until the next heading. A list line with more
// indent than the lowest one in the section (a nested item) joins its parent item. A tab counts as 4 columns.
export function blockingItems(text) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const at = lines.findIndex((l) => /^#{1,6}\s*Blocking\b/i.test(l));
  if (at < 0) return [];
  const section = [];
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,6}\s/.test(l) || /^```/.test(l)) break;
    section.push(l);
  }
  const width = (l) => /^\s*/.exec(l)[0].replace(/\t/g, "    ").length;
  const marker = /^\s*(?:[-*]|\d+[.)])\s+(.*\S)/;
  const top = Math.min(...section.filter((l) => marker.test(l)).map(width));
  const items = [];
  for (const l of section) {
    const m = marker.exec(l);
    if (m && width(l) <= top) items.push(m[1]);
    else if (items.length && (m || /^\s{2,}\S/.test(l))) items[items.length - 1] += ` ${l.trim()}`;
    else if (m) items.push(m[1]);
  }
  return items.filter((i) => !/^none\b/i.test(i));
}

export const fromKind = (cell) => (/verifier/i.test(cell || "") ? "verifier fail" : "maintainer comment");

export const CHECK_KINDS = ["lint", "type", "test", "doctor", "api"];
// Kinds whose target is a file that the PR itself must change.
const FILE_KINDS = ["lint", "test"];

const TABLES = [
  { name: "Corrections", heading: /^#{1,6}\s*\**\s*corrections\b/i },
  { name: "Reviewer findings", heading: /^#{1,6}\s*\**\s*reviewer findings\b/i },
];

// The table helpers are shared with plan-coverage.mjs.
export const cells = (line) => {
  const t = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return t.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
};
export const isRule = (line) => /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(line.trim());
export const isHeading = (line) => /^#{1,6}\s/.test(line);

// Rows of both tables, found by their heading. A bold line ("**Corrections**") also counts as a heading, since the
// skill names the sections in bold. Each row: { table, row (1-based within the table), cells, check, short }.
export function parseCorrections(body) {
  const lines = String(body || "").split(/\r?\n/);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/^\s*\*\*(.+?)\*\*\s*:?\s*$/, "## $1");
    const t = TABLES.find((x) => x.heading.test(line));
    if (!t) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j].trim().startsWith("|")) {
      if (isHeading(lines[j])) break;
      j++;
    }
    if (j >= lines.length || !lines[j].trim().startsWith("|")) {
      found.push({ table: t.name, header: null, rows: [] });
      continue;
    }
    const header = cells(lines[j]).map((h) => h.toLowerCase());
    let k = j + 1;
    if (k < lines.length && isRule(lines[k])) k++;
    const rows = [];
    for (; k < lines.length && lines[k].trim().startsWith("|"); k++) rows.push(cells(lines[k]));
    found.push({ table: t.name, header, rows });
  }
  return found;
}

// A Check cell: `<kind>: <target>` or `none: <reason>`. Returns the problem text, or "" when it is valid.
export function checkCell(cell, changedFiles, checkNames = []) {
  const text = String(cell || "").replace(/[`*_]/g, "").trim();
  if (!text) return "the Check cell is empty";
  const m = text.match(/^([A-Za-z][A-Za-z0-9-]*)\s*:\s*(.*)$/s);
  if (!m) return `the Check cell "${text}" is not \`<kind>: <target>\` or \`none: <reason>\``;
  const kind = m[1].toLowerCase();
  const rest = m[2].trim();
  if (kind === "none") return rest ? "" : "`none:` names no reason";
  if (!CHECK_KINDS.includes(kind) && !checkNames.includes(kind)) return `unknown check kind "${m[1]}" (use ${[...CHECK_KINDS, ...checkNames].join(", ")} or none)`;
  if (!rest) return `\`${kind}:\` names no path or name`;
  if (FILE_KINDS.includes(kind) && changedFiles && !changedFiles.some((f) => rest === f || rest.startsWith(`${f} `) || rest.startsWith(`${f}:`) || rest.startsWith(`${f}#`)))
    return `\`${kind}: ${rest}\` is not a file in the PR's diff`;
  return "";
}

export function checkVerifierRows(tables, comments, config) {
  const runs = [];
  let needed = 0;
  for (const comment of comments) {
    if (!trustedReport(comment, config)) continue;
    const { report } = extractReport(comment.body, { lenient: true });
    if (report?.role !== "verifier" || report.status !== "fail") continue;
    runs.push(report.run);
    needed += Math.max(1, blockingItems(comment.body).length);
  }
  if (!needed) return [];
  const corrections = tables.filter(t => t.table === "Corrections" && t.rows.length);
  if (!corrections.length) {
    return [`Corrections: no table, but the PR has ${runs.length} verifier fail report(s) with ${needed} blocking item(s) to answer`];
  }
  let found = 0;
  for (const table of corrections) {
    const from = table.header.indexOf("from");
    found += table.rows.filter(row => fromKind(row[from]) === "verifier fail").length;
  }
  if (found >= needed) return [];
  return [`Corrections: ${found} verifier row(s), the verifier fails need ${needed} (${runs.join(", ")})`];
}

// A Reviewer findings row with a `test:` check must say how the test relates to the fix: one of these statements
// in the resolution cell or after the path in the Check cell. Whole words, any case, spaces or tabs between words.
export const EVIDENCE_PHRASES = ["failed before the fix", "argued from the diff"];
const evidenceRe = (p) => new RegExp(`(?<![\\w])${p.replace(/ /g, "[ \\t]+")}(?![\\w])`, "i");

// The text after the cited path, so a phrase in the file name does not count. The path is the longest changed file
// that the text starts with (as in checkCell); without a file list it is the first word.
function afterPath(rest, changedFiles) {
  const hit = (changedFiles || []).filter((f) => rest === f || rest.startsWith(`${f} `) || rest.startsWith(`${f}:`) || rest.startsWith(`${f}#`)).sort((a, b) => b.length - a.length)[0];
  return hit ? rest.slice(hit.length) : rest.replace(/^\S+/, "");
}

function missingEvidence(table, header, r, col, changedFiles) {
  if (table !== "Reviewer findings") return false;
  const text = String(r[col] || "").replace(/[`*_]/g, "").trim();
  const m = text.match(/^([A-Za-z][A-Za-z0-9-]*)\s*:\s*(.*)$/s);
  if (!m || m[1].toLowerCase() !== "test" || !m[2].trim()) return false;
  const res = header.findIndex((h) => h.startsWith("fixed in"));
  const hay = `${res >= 0 ? r[res] : ""}\n${afterPath(m[2].trim(), changedFiles)}`;
  return !EVIDENCE_PHRASES.some((p) => evidenceRe(p).test(hay));
}

// Problems of the parsed tables, each naming the table and the row. No tables, or tables without rows, pass.
// `evidence: false` skips the test-evidence check (the control arm of the handover rules experiment).
export function checkCorrections(tables, changedFiles, checkNames = [], { evidence = true } = {}) {
  const problems = [];
  for (const t of tables) {
    if (!t.rows.length) continue;
    const col = t.header ? t.header.indexOf("check") : -1;
    if (col < 0) {
      problems.push(`${t.table}: the table has no Check column`);
      continue;
    }
    t.rows.forEach((r, i) => {
      if (r.length < t.header.length) return problems.push(`${t.table} row ${i + 1}: ${r.length} cells, the header has ${t.header.length}`);
      const p = checkCell(r[col], changedFiles, checkNames);
      if (p) problems.push(`${t.table} row ${i + 1}: ${p}`);
      else if (evidence && missingEvidence(t.table, t.header, r, col, changedFiles))
        problems.push(
          `${t.table} row ${i + 1}: the \`test:\` check says nothing about the evidence; add "${EVIDENCE_PHRASES[0]}" or "${EVIDENCE_PHRASES[1]}" for each cited test case in the Fixed in / why not cell or after the path in the Check cell`,
        );
    });
  }
  return problems;
}
