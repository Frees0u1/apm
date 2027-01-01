// The verifier's repository memory: a short, versioned file of what must hold in this repository.
// Rules for adding and pruning: workflow/spec/memory.md.
import { createHash } from "node:crypto";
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

const suffix = /(\s)\(([^()]+)\)([.\s]*)$/;
const references = citation => citation.match(/(?:\bPR\s+)?#\d+\b|[\w./-]+\.[\w-]+/gi) ?? [];
const citedKeys = line => references(suffix.exec(line)?.[2] ?? "").map(key);
const repeatMarker = /\bsame rule as\s+/i;

function sources(line) {
  const citation = suffix.exec(line)?.[2] ?? "";
  const [own, repeat = ""] = citation.split(repeatMarker);
  return { refs: references(own), targets: repeat.match(/#\d+\b/g) ?? [] };
}
const key = ref => ref.replace(/^PR\s+/i, "");

function mergeSources(lines, index, refs) {
  const old = lines[index];
  const seen = new Set(citedKeys(old));
  const fresh = refs.filter(ref => {
    if (seen.has(key(ref))) return false;
    seen.add(key(ref));
    return true;
  });
  if (!fresh.length) return;
  const list = fresh.join(", ");
  lines[index] = suffix.test(old)
    ? old.replace(suffix, (_, space, citation, end) => {
      const updated = repeatMarker.test(citation)
        ? citation.replace(repeatMarker, marker => `${list}, ${marker}`)
        : `${citation}, ${list}`;
      return `${space}(${updated})${end}`;
    })
    : old.replace(/[.\s]*$/, end => ` (${list})${end}`);
  return { line: index + 1, sources: fresh };
}

// Every target must identify the same single line, even after a prune.
function repeatIndex(lines, targets) {
  if (!targets.length) return -1;
  const citations = lines.map(line => line.startsWith("- ") ? citedKeys(line) : []);
  const index = citations.findIndex(refs => targets.some(target => refs.includes(target)));
  if (index < 0 || !targets.every(target => citations[index].includes(target))) return -1;
  return citations.slice(index + 1).some(refs => targets.some(target => refs.includes(target))) ? -1 : index;
}

// Append a new rule or extend a matching citation.
export function addEntry(text, section, entry, date = utcDay(Date.now())) {
  const title = SECTIONS[section];
  if (!title) throw new Error(`section must be one of ${Object.keys(SECTIONS).join(", ")}`);
  const line = entry.replace(/\s+/g, " ").trim();
  if (!line) throw new Error("the entry is empty");
  const lines = text.split("\n");
  const { refs, targets } = sources(line);
  const rule = norm(line);
  const match = lines.findIndex(old => old.startsWith("- ") && norm(old.slice(2)) === rule);
  const index = match >= 0 ? match : repeatIndex(lines, targets);
  if (index >= 0) {
    const merged = mergeSources(lines, index, refs);
    return merged ? { text: lines.join("\n"), added: false, merged } : { text, added: false };
  }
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

const size = (text) => ({ lines: text.split("\n").length, bytes: Buffer.byteLength(text) });
const over = ({ lines, bytes }) => lines > MAX_LINES || bytes > MAX_BYTES;
export const pruneWarning = (text) => over(size(text)) ? "Verifier memory exceeds a limit. Run apm-flow memory prune." : "";

const hash = (text) => createHash("sha256").update(text).digest("hex");

function entries(text) {
  let section;
  return text.split("\n").flatMap((text, index) => {
    if (text.startsWith("#")) section = Object.values(SECTIONS).find(title => text.trim() === `## ${title}`);
    const match = /^- (\d{4}-\d\d-\d\d): (.+)/.exec(text);
    return section && match ? [{ line: index + 1, text, date: match[1], rule: match[2] }] : [];
  });
}

// Only equate explicit prohibitions with the same subject and action.
function equivalent(rule) {
  return rule.replace(/^(?:never|do not|must not) /, "never ");
}

export function proposePrune(text, { today = utcDay(Date.now()), missing = () => false, checks = [] } = {}) {
  const cutoff = new Date(today);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 3);
  if (cutoff.getUTCDate() !== Number(today.slice(-2))) cutoff.setUTCDate(0);
  const actions = [];
  const retained = new Map();
  const remaining = [];
  const projected = size(text);
  const lines = text.split("\n");
  function remove(entry, reason, keep) {
    const { line, text } = entry;
    actions.push({ line, text, reason, action: keep ? "merge" : "delete", ...(keep && { keep: keep.line }) });
    projected.lines--;
    projected.bytes -= Buffer.byteLength(text) + (line === lines.length ? 0 : 1);
  }
  for (const entry of entries(text).sort((a, b) => b.date.localeCompare(a.date))) {
    const key = norm(entry.rule);
    const source = /\(([\w.-]+(?:\/[\w.-]+)*\.\w+)\)\.?$/.exec(entry.rule)?.[1];
    const check = checks.find(name => entry.rule === `Run ${name}`);
    if (source && missing(source)) remove(entry, `Missing source ${source}`);
    else if (check) remove(entry, `Configured check ${check}`);
    else if (entry.date < utcDay(cutoff.getTime())) remove(entry, "Older than three months");
    else if (retained.has(key)) remove(entry, "Duplicate", retained.get(key));
    else if (retained.has(equivalent(key))) remove(entry, "Equivalent rule", retained.get(equivalent(key)));
    else {
      retained.set(key, entry);
      retained.set(equivalent(key), entry);
      remaining.push(entry);
    }
  }
  for (const entry of remaining.sort((a, b) => a.date.localeCompare(b.date))) {
    if (!over(projected)) break;
    remove(entry, "Oldest entry to meet limits");
  }
  // A merge target can itself fall under the size limit cut.
  const removed = new Set(actions.map(a => a.line));
  for (const action of actions) {
    if (removed.has(action.keep)) {
      delete action.keep;
      action.action = "delete";
      action.reason = "Oldest entry to meet limits";
    }
  }
  return { hash: hash(text), actions, projected };
}

export function applyPrune(text, proposal) {
  if (proposal?.hash !== hash(text)) throw new Error("Stale memory proposal");
  const valid = new Map(entries(text).map(e => [e.line, e.text]));
  const removed = new Set();
  if (!Array.isArray(proposal.actions)) throw new Error("Invalid memory proposal");
  for (const a of proposal.actions) {
    if (!valid.has(a.line) || valid.get(a.line) !== a.text || removed.has(a.line) ||
        typeof a.reason !== "string" || !a.reason.trim() ||
        !(a.action === "delete" && a.keep === undefined || a.action === "merge" && valid.has(a.keep))) {
      throw new Error("Invalid memory action");
    }
    removed.add(a.line);
  }
  if (proposal.actions.some(a => removed.has(a.keep))) throw new Error("Missing merge target");
  return text.split("\n").filter((_, i) => !removed.has(i + 1)).join("\n");
}

export function checkMemory(text) {
  const { lines, bytes } = size(text);
  const problems = [];
  for (const t of Object.values(SECTIONS)) if (!text.split("\n").some((l) => l.trim() === `## ${t}`)) problems.push(`missing section "## ${t}"`);

  if (lines > MAX_LINES) problems.push(`${lines} lines; prune to at most ${MAX_LINES}`);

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
  const merged = [];
  const added = proposals.filter((p) => {
    const out = addEntry(next, p.section, p.entry);
    next = out.text;
    if (out.merged) merged.push(out.merged);
    return out.added;
  });
  return { text: next, added, merged };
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
  // Persist citation updates even when no rule was added.
  const { text, added, merged } = collectProposals(fs.readFileSync(target, "utf8"), verifierProposals(items, config));
  if (added.length || merged.length) atomicWrite(target, text);
  const warning = pruneWarning(text);
  return { added: added.length, ...(merged.length ? { merged: merged.length } : {}), ...(warning ? { warning } : {}) };
}
