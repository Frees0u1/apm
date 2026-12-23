// The verifier's repository memory: a short, versioned file of what must hold in this repository.
// Rules for adding and pruning: workflow/spec/memory.md.
import fs from "node:fs";
import path from "node:path";
import { atomicWrite } from "./atomic-write.mjs";
import { isTracked, memoryFile } from "./config.mjs";
import { extractReport, reportDetails, selectReportItem } from "./report.mjs";
import { utcDay } from "../../shared/helpers.mjs";

export const SECTIONS = {
  invariants: "Invariants",
  checks: "Always check",
  pitfalls: "Recurring pitfalls",
  intentional: "Intentional (not bugs)",
};
export const MAX_LINES = 120;
export const MAX_BYTES = 8000;

export const TEMPLATE = `# Verifier memory

Read by the apm-verifier before every verdict. Keep each entry to one line and the whole file under ${MAX_LINES} lines.
Entries cite where the rule comes from (a file, an issue, a PR). The supervisor adds lessons with \`apm-flow memory add\`.

${Object.values(SECTIONS).map((t) => `## ${t}\n`).join("\n")}`;

// Equal entries ignore the date, a trailing "(source)", case and punctuation.
const norm = (s) => s.toLowerCase().replace(/^\d{4}-\d{2}-\d{2}:\s*/, "").replace(/\s*\([^)]*\)[.\s]*$/, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

// Appends "- YYYY-MM-DD: entry" under the section unless an equivalent entry exists anywhere. Returns { text, added }.
export function addEntry(text, section, entry, date = utcDay(Date.now())) {
  const title = SECTIONS[section];
  if (!title) throw new Error(`section must be one of ${Object.keys(SECTIONS).join(", ")}`);
  const line = entry.replace(/\s+/g, " ").trim();
  if (!line) throw new Error("the entry is empty");
  const existing = text.split("\n").filter((l) => l.startsWith("- ")).map((l) => norm(l.slice(2)));
  if (existing.includes(norm(line))) return { text, added: false };
  const lines = text.split("\n");
  let at = lines.findIndex((l) => l.trim() === `## ${title}`);
  if (at < 0) {
    lines.push("", `## ${title}`, "");
    at = lines.length - 2;
  }
  let end = at + 1;
  while (end < lines.length && !lines[end].startsWith("## ")) end++;
  while (end > at + 1 && !lines[end - 1].trim()) end--; // after the section's last entry, before blank lines
  lines.splice(end, 0, `- ${date}: ${line}`);
  return { text: lines.join("\n"), added: true };
}

export function checkMemory(text) {
  const problems = [];
  for (const t of Object.values(SECTIONS)) if (!text.split("\n").some((l) => l.trim() === `## ${t}`)) problems.push(`missing section "## ${t}"`);
  const lines = text.split("\n").length;
  if (lines > MAX_LINES) problems.push(`${lines} lines; prune to at most ${MAX_LINES}`);
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_BYTES) problems.push(`${bytes} bytes; prune to at most ${MAX_BYTES}`);
  return problems;
}

// Lessons a verifier proposes in its report, under a "### Memory" heading as `- <section>: <entry>` lines.
export function extractProposals(text) {
  const lines = String(text || "").split("\n");
  // The last Memory heading outside a fenced block: a quote in a fence is not the verifier's own section.
  let at = -1;
  let fenced = false;
  lines.forEach((l, i) => {
    if (l.trim().startsWith("```")) fenced = !fenced;
    else if (!fenced && /^#{2,4}\s+Memory\s*$/i.test(l.trim())) at = i;
  });
  if (at < 0) return [];
  const out = [];
  for (const l of lines.slice(at + 1)) {
    if (/^#{1,4}\s/.test(l.trim()) || l.startsWith("```")) break;
    const m = /^\s*-\s*(\w+):\s*(.+)$/.exec(l);
    if (m && SECTIONS[m[1]]) out.push({ section: m[1], entry: m[2].trim() });
  }
  return out;
}

// Lessons from the newest trusted, parsed verifier report among comment items, read only from its details before the
// last apm-report block. A fallback invalid block from selectReportItem or any other role returns [].
export function verifierProposals(items, config) {
  const item = selectReportItem(items, config, { role: "verifier" });
  if (!item) return [];
  const { report } = extractReport(item.body, { lenient: true });
  if (report?.role !== "verifier") return [];
  return extractProposals(reportDetails(item.body));
}

// Adds every proposed lesson ({ section, entry }) to the memory text. Returns { text, added }.
export function collectProposals(text, proposals) {
  let next = text;
  const added = proposals.filter((p) => {
    const out = addEntry(next, p.section, p.entry);
    next = out.text;
    return out.added;
  });
  return { text: next, added };
}

// The verifier's lessons from its latest parsed report on the PR, into a local (untracked) verifier memory that exists.
// A tracked memory changes only through a PR, so it is left alone. Returns { added } or { added: 0, skipped }.
export function collectMemoryFile(config, items) {
  const rel = config?.verifierMemory;
  const root = config?.root;
  if (!rel || !root) return { added: 0, skipped: "no verifier memory configured" };
  const target = memoryFile(root, rel);
  if (!fs.existsSync(target)) return { added: 0, skipped: "no verifier memory file" };
  if (target === path.join(root, rel) && isTracked(root, rel)) return { added: 0, skipped: "the memory is tracked: it changes through a PR" };
  const { text, added } = collectProposals(fs.readFileSync(target, "utf8"), verifierProposals(items, config));
  if (added.length) atomicWrite(target, text);
  return { added: added.length };
}
