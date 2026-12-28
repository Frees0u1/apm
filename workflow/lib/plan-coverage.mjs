// The handover check of the plan's acceptance criteria (workflow/spec/report.md, "PR body tables"): an AC that is not
// fully done needs its own entry in "Deviations from the plan", and every AC of the plan needs a row in the PR body's
// "Acceptance criteria" table. Pure functions, except readPlanAcIds, which reads the issue's plan through `gh`.
import { firstLine } from "../../shared/helpers.mjs";
import { cells, isHeading, isRule } from "./corrections.mjs";
import { extractPlan, latestPlanItem, planOptions } from "./plan.mjs";

// A cell that says the AC is not fully done. Matched in the table's cells only, never in the free text of the body.
const PARTIAL = /\b(partial|partially|not done|not met|skipped)\b/i;
const AC_HEADING = /^#{1,6}\s*\**\s*acceptance criteria\b/i;
// The Deviations label, as a heading or a bold line. The text after the label (and its colon) belongs to the section.
const DEVIATIONS_LABEL = /^\s*(?:#{1,6}\s*)?\*{0,2}\s*deviations from the plan\s*\*{0,2}\s*:?\s*\*{0,2}\s*(.*)$/i;
// A bold line that stands alone names a section, like a heading does.
const BOLD_LINE = /^\s*\*\*[^*].*\*\*\s*:?\s*$/;
const endsSection = (line) => isHeading(line) || BOLD_LINE.test(line);
// In the Deviations section a bold line such as `**AC-2**` is content. Only a heading or a known section name ends it.
const SECTION_NAME = /^\s*\*\*\s*(acceptance criteria|corrections|reviewer findings|self-review|verification|known limits|measurements|local checks)\b/i;
const endsDeviations = (line) => isHeading(line) || SECTION_NAME.test(line);

const asHeading = (line) => line.replace(/^\s*\*\*(.+?)\*\*\s*:?\s*$/, "## $1");

// The lines with every fenced code block blanked, so an example in a fence is never read as the real section.
function withoutFences(body) {
  let fence = null;
  return String(body || "").split(/\r?\n/).map((line) => {
    const m = line.match(/^\s*(`{3,}|~{3,})/);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
      return "";
    }
    if (m) {
      fence = m[1];
      return "";
    }
    return line;
  });
}

// Whole-token match: `AC-1` does not match `AC-10` or `XAC-1`.
const tokenRe = (id) => new RegExp(`(?<![A-Za-z0-9-])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9-])`, "i");
const AC_ID = /(?<![A-Za-z0-9-])AC-\d+(?![A-Za-z0-9-])/i;

// The rows of the first Acceptance criteria table: [{ cells }], or null when the body has none. The table needs the
// header `| AC | ... |` and the separator line right below it, and it must come before the next heading or bold line.
// A table with the header and no data rows gives [].
export function parseAcTable(body) {
  const lines = withoutFences(body);
  for (let i = 0; i < lines.length; i++) {
    if (!AC_HEADING.test(asHeading(lines[i]))) continue;
    let j = i + 1;
    while (j < lines.length && !lines[j].trim().startsWith("|") && !endsSection(lines[j])) j++;
    if (j + 1 >= lines.length || !lines[j].trim().startsWith("|") || !/^ac\b/i.test(cells(lines[j])[0] || "") || !isRule(lines[j + 1])) continue;
    const rows = [];
    for (let k = j + 2; k < lines.length && lines[k].trim().startsWith("|"); k++) rows.push({ cells: cells(lines[k]) });
    return rows;
  }
  return null;
}

// The text of the Deviations from the plan section (also the text after its label on the same line), or "" when it is missing.
export function parseDeviations(body) {
  const lines = withoutFences(body);
  // Every label starts a section: a prose line that begins with the same words must not hide the real section.
  const out = [];
  lines.forEach((line, start) => {
    const m = line.match(DEVIATIONS_LABEL);
    if (!m) return;
    out.push(m[1]);
    for (let i = start + 1; i < lines.length && !endsDeviations(lines[i]); i++) out.push(lines[i]);
  });
  return out.join("\n");
}

// The AC ids of a plan: `AC-<n>` at the start of each `ac` string.
export const planAcIds = (plan) => (plan?.ac || []).map((s) => String(s).match(/^\s*(AC-\d+)\b/i)?.[1]).filter(Boolean);

// { problems, warnings }. planAcIds: the plan's ids, or null when the plan cannot be read (planNote says why).
export function coverageProblems({ body, planAcIds: planIds = null, planNote = "" }) {
  const problems = [];
  const warnings = [];
  const rows = parseAcTable(body);
  if (!rows) {
    warnings.push("the PR body has no Acceptance criteria table (`| AC | Done in | Evidence |`): the AC coverage check did not run");
    return { problems, warnings };
  }
  const deviations = parseDeviations(body);
  rows.forEach((r, i) => {
    const status = r.cells.slice(1).find((c) => PARTIAL.test(c));
    if (!status) return;
    const id = r.cells[0]?.match(AC_ID)?.[0];
    if (!id) return problems.push(`Acceptance criteria row ${i + 1} says "${status.match(PARTIAL)[0]}" but names no AC id in its first cell, so no Deviations from the plan entry can match it`);
    if (!tokenRe(id).test(deviations)) problems.push(`${id} is not fully done (Acceptance criteria row ${i + 1}) but Deviations from the plan has no entry that names ${id}`);
  });
  if (planIds === null) warnings.push(`the AC ids of the plan are unknown${planNote ? ` (${planNote})` : ""}: the check for a missing Acceptance criteria row did not run`);
  else {
    for (const id of planIds) {
      if (!rows.some((r) => tokenRe(id).test(r.cells[0] || ""))) problems.push(`${id} of the plan has no row in the Acceptance criteria table`);
    }
  }
  return { problems, warnings };
}

// The issue a PR body closes or refers to: the last `Closes #n` or `Refs #n` (also Fixes/Resolves). null when none.
export const issueOf = (body) => {
  const all = [...String(body || "").matchAll(/\b(?:closes|fixes|resolves|refs)\s+#(\d+)/gi)];
  return all.length ? Number(all.at(-1)[1]) : null;
};

// { ids, note }: the AC ids of the newest trusted plan of the PR's issue. ids is null, with a note, when it cannot be
// read: no issue in the body, a `gh` failure, no trusted plan or an invalid one. Never throws.
export function readPlanAcIds({ body, gh, loadConfig }) {
  const issue = issueOf(body);
  if (!issue) return { ids: null, note: "the PR body has no `Closes #<n>` or `Refs #<n>`" };
  try {
    const config = loadConfig();
    const item = latestPlanItem(gh.issueItems(issue), config);
    if (!item) return { ids: null, note: `#${issue} has no trusted plan comment` };
    const { plan, errors } = extractPlan(item.body, planOptions(config));
    if (!plan) return { ids: null, note: `the plan of #${issue} is invalid: ${errors.join("; ")}` };
    return { ids: planAcIds(plan), note: "" };
  } catch (e) {
    return { ids: null, note: `reading #${issue} failed: ${firstLine(e.message)}` };
  }
}
