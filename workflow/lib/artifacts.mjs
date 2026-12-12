// The PR body's verification sections (workflow/spec/report.md, "PR body tables"): every `verification` entry of the
// base config whose `paths` match a changed file needs a `Verification: <name>` section with content. Pure functions,
// no I/O.
import path from "node:path";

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

// One line per problem: an unnamed entry that matches, or a matching entry whose section is missing or empty.
export function missingArtifacts(entries, changedFiles, body) {
  const sections = parseVerificationSections(body);
  const problems = [];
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
