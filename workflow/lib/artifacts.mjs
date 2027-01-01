// The PR body's verification sections (workflow/spec/report.md, "PR body tables"): every `verification` entry of the
// base config whose `paths` match a changed file needs a `Verification: <name>` section with content, and every
// path-scoped check of the base config whose `paths` match a changed file needs its command in the body. Pure
// functions, no I/O.
import path from "node:path";
import { checkEntries } from "../../shared/config-schema.mjs";

const level = (line) => (line.match(/^(#{1,6})\s/) || [])[1]?.length ?? 0;
const isBoldLine = (line) => /^\s*\*\*[^*]+\*\*\s*:?\s*$/.test(line);
const NAME = /^\s*(?:#{1,6}\s*)?\**\s*verification\s*:\s*([A-Za-z0-9][A-Za-z0-9-]*)\s*\**\s*:?\s*$/i;

// name -> section text (lowercase names), found by a heading or a bold line `Verification: <name>`. The content runs up
// to the next heading of the same or a higher level (a bold line opens a section that ends at any heading) or the next
// `Verification:` line, so a sub-heading or a bold label inside the artifact is content. A name that appears twice
// keeps the longer content.
export function parseVerificationSections(body) {
  const lines = String(body || "").split(/\r?\n/);
  const out = new Map();
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(NAME);
    const own = level(lines[i]);
    if (!m || !(own || isBoldLine(lines[i]))) continue;
    let j = i + 1;
    while (j < lines.length && !(level(lines[j]) && level(lines[j]) <= (own || 6)) && !NAME.test(lines[j])) j++;
    const text = lines.slice(i + 1, j).join("\n").trim();
    const key = m[1].toLowerCase();
    if (text.length >= (out.get(key)?.length ?? 0)) out.set(key, text);
  }
  return out;
}

const CAPTURE_LINE = /^\s*(?:[-*]\s*)?\**\s*Capture\s*:\**\s*(.*)$/im;
const FIGMA_URL = /^<?https:\/\/www\.figma\.com\/(?:design|file|make)\/\S+>?\s*$/i;
// A `Capture: none` reason must name the path tried (and so its failure) or say Figma is not set up.
const PATH_TRIED = /send_code_to_figma|generate_figma_design|html import/i;
const NOT_SET_UP = /not (?:set up|configured|installed|connected)/i;

function* linesOutsideFences(text) {
  let fence = null;
  for (const line of text.split(/[\r\n\u2028\u2029]/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    yield line;
  }
}

// A design draft needs one reference. Always check supplied references.
export function captureProblems(body, { required = false } = {}) {
  const text = String(body || "");
  const problems = [];
  let hasPrototype = false;
  for (const line of linesOutsideFences(text)) {
    const match = line.match(/^\s*(?:[-*]\s*)?\**\s*Prototype\s*:\**[ \t]*(.*)$/i);
    if (!match) continue;
    // Ordinary PRs can point to a local HTML file in prose.
    if (!required && /^see[ \t]+(?:[\w.-]+\/)+[\w.-]+\.html[ \t]*$/i.test(match[1])) continue;
    hasPrototype = true;
    const [server, ref, extra] = match[1].replace(/[ \t]+$/, "").split(/[ \t]+/);
    const expected = "Use `Prototype: <server> <slug>/r<N>`.";
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(server)) {
      problems.push(`Invalid Prototype: server. ${expected}`);
    } else if (!/^[A-Za-z0-9][A-Za-z0-9_-]*\/r[1-9][0-9]*$/.test(ref || "")) {
      problems.push(`Invalid Prototype: reference. ${expected}`);
    } else if (extra) {
      problems.push(`Extra text after the Prototype: reference. ${expected}`);
    }
  }
  const capture = text.match(CAPTURE_LINE);
  if (capture) problems.push(...validateCapture(capture[1].trim()));
  else if (required && !hasPrototype) problems.push("The design draft needs a `Capture:` line or `Prototype: <server> <slug>/r<N>`.");
  return problems;
}

function validateCapture(value) {
  if (FIGMA_URL.test(value)) return [];
  const none = /^none\b\.?\s*(.*)$/i.exec(value);
  if (!none) return [`the \`Capture:\` line is neither a Figma design URL nor \`none. <reason>\`: "${value.slice(0, 80)}"`];
  const reason = none[1].replace(/;?\s*review from the screenshots.*$/i, "").trim();
  const names = PATH_TRIED.test(reason);
  if (!names && !NOT_SET_UP.test(reason)) return [`\`Capture: none\` names no path tried and no "not set up" reason: "${reason.slice(0, 80)}"; write the path (HTML import with send_code_to_figma) and why it failed, or that Figma is not set up`];
  if (names && !NOT_SET_UP.test(reason) && /generate_figma_design/i.test(reason) && !/send_code_to_figma|html import/i.test(reason)) return ["`Capture: none` gives only a missing `generate_figma_design` as the reason; try the HTML import (send_code_to_figma) and name its failure"];
  return [];
}

const squash = (s) => String(s || "").replace(/\s+/g, " ");

// The path-scoped checks (config `checks`, {command, paths}) whose paths match a changed file and whose command the
// body does not name: one line each. A check without paths applies to every change and is not listed here.
export function missingChecks(checks, changedFiles, body) {
  const text = squash(body);
  const problems = [];
  for (const c of checkEntries(checks)) {
    if (!c.paths) continue;
    const hit = (changedFiles || []).find((f) => c.paths.some((g) => path.matchesGlob(f, g)));
    if (hit && !text.includes(squash(c.command))) problems.push(`Check: ${c.name} is missing (the PR changes ${hit}, which matches ${c.paths.join(", ")}): run \`${c.command}\` and list it with its result and head`);
  }
  return problems;
}

// One line per problem: an unnamed entry that matches, or a matching entry whose section is missing or empty; a
// matching path-scoped check that the body does not name; with `design` set, or whenever the body has a `Capture:`
// line, the `Capture:` line problems too.
export function missingArtifacts(entries, changedFiles, body, { design = false, checks = {} } = {}) {
  const sections = parseVerificationSections(body);
  const problems = [...captureProblems(body, { required: design }), ...missingChecks(checks, changedFiles, body)];
  for (const entry of entries || []) {
    const paths = Array.isArray(entry?.paths) ? entry.paths : [];
    const hit = (changedFiles || []).find((f) => paths.some((g) => path.matchesGlob(f, g)));
    if (!hit) continue;
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (!name) {
      problems.push(`a verification entry for ${paths.join(", ")} has no name (matches ${hit}); the base config must name it`);
      continue;
    }
    const text = sections.get(name.toLowerCase());
    if (text === undefined) problems.push(`Verification: ${name} is missing (the PR changes ${hit}, which matches ${paths.join(", ")})`);
    else if (!text) problems.push(`Verification: ${name} is empty`);
  }
  return problems;
}
