// Eva local link detector: scans relative Markdown file links in docs/ and workflow/spec/ at one fixed git revision,
// emitting delivery samples (scripts/eva/sample.mjs) under the shared run budget (workflow/spec/report.md, "Local link samples").
// Offline: makes no network call, reads only git objects at one resolved commit SHA, and writes nothing.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import { privateContent } from "../../server/github-privacy.mjs";
import { createBudget, resolveLimits } from "./budget.mjs";
import { SAMPLE_KIND, SAMPLE_VERSION, sampleId, validateSample } from "./sample.mjs";
import { REPO, SAFE_PATH } from "./snapshot.mjs";

export const DETECTOR_ID = "doc-links";
export const DETECTOR_VERSION = "0.1.0";
export const SAMPLE_CLASS = "missing-local-target";
export const SCAN_ROOTS = ["docs", "workflow/spec"];

const FULL_SHA = /^[0-9a-f]{40}$/;
// Two or more scheme characters before ":" catches URI schemes (http:, https:, mailto:, ftp:, data:, etc.)
// while leaving single-letter Windows drive paths (C:/...) to be rejected as out-of-tree.
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]+:/;
const WINDOWS_DRIVE = /^[A-Za-z]:/;

const sha256Hex = (value) => crypto.createHash("sha256").update(value).digest("hex");

function isCanonicalSafePath(p) {
  return typeof p === "string" && SAFE_PATH.test(p) && p.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

function resolveInstant(now) {
  const raw = typeof now === "function" ? now() : now ?? Date.now();
  const d = raw instanceof Date ? raw : new Date(raw);
  if (!Number.isFinite(d.getTime())) throw new Error("now must be a valid instant");
  return d.toISOString();
}

function runGit(root, args, maxBuffer = 16 * 1024 * 1024) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveRevision(root, revision) {
  if (typeof revision !== "string" || !revision || revision.startsWith("-") || /[\0\r\n]/.test(revision)) return null;
  try {
    const out = runGit(root, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]).trim();
    return FULL_SHA.test(out) ? out : null;
  } catch {
    return null;
  }
}

function listTree(root, sha, paths = []) {
  const args = ["ls-tree", "-r", "--name-only", "-z", sha];
  if (paths.length) args.push("--", ...paths);
  const out = runGit(root, args);
  if (!out) return [];
  return out.split("\0").filter(Boolean).sort();
}

function blobSize(root, sha, filePath) {
  const out = runGit(root, ["cat-file", "-s", `${sha}:${filePath}`]).trim();
  const n = Number(out);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`unexpected blob size for ${filePath}`);
  return n;
}

function readBlob(root, sha, filePath, maxFileBytes) {
  const maxBuffer = Math.max(maxFileBytes + 4096, 1024 * 1024);
  return runGit(root, ["cat-file", "blob", `${sha}:${filePath}`], maxBuffer);
}

function classifyDestination(dest) {
  if (dest.startsWith("//") || URI_SCHEME.test(dest)) return "external";
  if (dest.startsWith("#")) return "fragmentOnly";
  if (dest.startsWith("/")) return "rootAbsolute";
  return "relative";
}

function unescapeDest(dest) {
  return dest.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, "$1");
}

// Parse a link destination starting at `start` inside `text` (after "(" or ":").
// Returns { dest, next } or null if malformed. `inParens` requires closing ")"; otherwise requires optional title + EOL.
function parseDestination(text, start, inParens) {
  let i = start;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= text.length) return null;

  let dest = "";
  if (text[i] === "<") {
    i++;
    while (i < text.length && text[i] !== ">" && text[i] !== "\n" && text[i] !== "\r") {
      if (text[i] === "\\" && i + 1 < text.length) {
        dest += text[i] + text[i + 1];
        i += 2;
      } else {
        dest += text[i++];
      }
    }
    if (text[i] !== ">") return null;
    i++;
    dest = dest.trim();
  } else {
    let depth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\n" || ch === "\r") break;
      if (ch === "\\" && i + 1 < text.length) {
        dest += ch + text[i + 1];
        i += 2;
        continue;
      }
      if (inParens) {
        if (ch === "(") {
          depth++;
          dest += ch;
          i++;
          continue;
        }
        if (ch === ")") {
          if (depth === 0) break;
          depth--;
          dest += ch;
          i++;
          continue;
        }
      }
      if (ch === " " || ch === "\t") break;
      dest += ch;
      i++;
    }
    if (depth !== 0) return null;
  }

  // Optional whitespace and optional title ("...", '...', (...)).
  let sawSpace = false;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) {
    sawSpace = true;
    i++;
  }
  if (i < text.length && (text[i] === '"' || text[i] === "'" || text[i] === "(")) {
    if (!inParens && !sawSpace) return null;
    const close = text[i] === "(" ? ")" : text[i];
    i++;
    while (i < text.length && text[i] !== close && text[i] !== "\n") {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else i++;
    }
    if (text[i] !== close) return null;
    i++;
    while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  }

  if (inParens) {
    if (text[i] !== ")") return null;
    i++;
  } else if (i < text.length && text[i] !== "\n" && text[i] !== "\r") {
    // Reference definitions may not have trailing non-whitespace prose after the destination/title.
    return null;
  }

  return { dest: unescapeDest(dest), next: i };
}

// Finds the closing backtick run of exact length `ticks` on the current line or later in `line`.
function findClosingBackticks(line, start, ticks) {
  let i = start;
  while (i < line.length) {
    if (line[i] === "`") {
      let run = 0;
      while (i + run < line.length && line[i + run] === "`") run++;
      if (run === ticks) return i + run;
      i += run;
    } else {
      i++;
    }
  }
  return -1;
}

// Strips inline code spans on one line while preserving length/positions by replacing code span contents with spaces,
// and counts each closed inline code span.
function stripInlineCode(line) {
  let out = "";
  let code = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === "\\" && i + 1 < line.length) {
      out += line[i] + line[i + 1];
      i += 2;
      continue;
    }
    if (line[i] === "`") {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks++;
      const end = findClosingBackticks(line, i + ticks, ticks);
      if (end !== -1) {
        code++;
        out += " ".repeat(end - i);
        i = end;
        continue;
      }
      out += line.slice(i, i + ticks);
      i += ticks;
      continue;
    }
    out += line[i++];
  }
  return { text: out, code };
}

// Extract inline links, images and reference definitions from Markdown text.
// Skips fenced code blocks, indented code blocks and inline code spans.
export function extractLinks(text) {
  const lines = text.split(/\r?\n/);
  const links = [];
  let code = 0;
  let fence = null; // { char: "`" | "~", len: number }
  let inIndented = false;
  let prevBlank = true;
  let listIndent = 0; // content column of the latest list item; fences and code inside an item sit deeper

  for (let idx = 0; idx < lines.length; idx++) {
    // A blockquote prefix ("> ") is not part of the content; strip it before every check.
    const rawLine = lines[idx].replace(/^(?: {0,3}> ?)+/, "");
    const lineNo = idx + 1;

    if (fence) {
      const closeRe = fence.char === "`" ? /^ *(`{3,})[ \t]*$/ : /^ *(~{3,})[ \t]*$/;
      const m = closeRe.exec(rawLine);
      if (m && m[1].length >= fence.len && rawLine.search(/\S/) <= fence.maxIndent) fence = null;
      continue;
    }

    const isBlank = /^[ \t]*$/.test(rawLine);
    if (isBlank) {
      prevBlank = true;
      inIndented = false;
      continue;
    }

    const indent = rawLine.search(/\S/);
    if (prevBlank && indent < listIndent) listIndent = 0;

    // Fenced code block opening: 0-3 spaces (more inside a list item) + 3+ backticks (no backtick in info string) or 3+ tildes.
    const fenceOpen = /^( *)(`{3,}|~{3,})(.*)$/.exec(rawLine);
    if (fenceOpen && fenceOpen[1].length <= listIndent + 3 && !(fenceOpen[2][0] === "`" && fenceOpen[3].includes("`"))) {
      fence = { char: fenceOpen[2][0], len: fenceOpen[2].length, maxIndent: listIndent + 3 };
      code++;
      prevBlank = false;
      inIndented = false;
      continue;
    }

    // Indented code block: 4+ spaces (4 past the list content column inside a list item) or a leading tab outside a list,
    // after a blank line (or start of file) or continuing an indented block.
    const codeIndent = new RegExp(listIndent ? `^ {${listIndent + 4}}` : "^(?: {4}|\\t)");
    if ((prevBlank || inIndented) && codeIndent.test(rawLine)) {
      if (!inIndented) code++;
      inIndented = true;
      prevBlank = false;
      continue;
    }

    inIndented = false;
    prevBlank = false;

    const item = /^( *)([-*+]|\d{1,9}[.)])( {1,4})\S/.exec(rawLine);
    if (item) listIndent = item[1].length + item[2].length + item[3].length;

    // Reference definition: 0-3 spaces, [label]: destination. A line that only looks like one falls through to the inline scan.
    const refMatch = /^ {0,3}\[(?!\s*\])((?:\\.|[^\]])+)\]:(.*)$/.exec(rawLine);
    if (refMatch) {
      const parsed = parseDestination(refMatch[2], 0, false);
      if (parsed) {
        if (parsed.dest) links.push({ line: lineNo, raw: parsed.dest, kind: classifyDestination(parsed.dest), syntax: "reference" });
        continue;
      }
    }

    // Inline links and images on this line (after stripping inline code spans).
    const stripped = stripInlineCode(rawLine);
    code += stripped.code;
    const line = stripped.text;

    for (let i = 0; i < line.length; i++) {
      if (line[i] === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (line[i] !== "]") continue;
      if (line[i + 1] !== "(") continue;

      // Verify there is an unescaped matching "[" before this "]".
      let depth = 1;
      let open = -1;
      for (let j = i - 1; j >= 0; j--) {
        // Count preceding backslashes to see if line[j] is escaped.
        let bs = 0;
        for (let k = j - 1; k >= 0 && line[k] === "\\"; k--) bs++;
        if (bs % 2 === 1) continue;
        if (line[j] === "]") depth++;
        else if (line[j] === "[") {
          depth--;
          if (depth === 0) {
            open = j;
            break;
          }
        }
      }
      if (open === -1) continue;

      const parsed = parseDestination(line, i + 2, true);
      if (!parsed || !parsed.dest) continue;

      let bs = 0;
      for (let k = open - 2; k >= 0 && line[k] === "\\"; k--) bs++;
      const isImage = open > 0 && line[open - 1] === "!" && bs % 2 === 0;
      links.push({
        line: lineNo,
        raw: parsed.dest,
        kind: classifyDestination(parsed.dest),
        syntax: isImage ? "image" : "inline",
      });
      i = parsed.next - 1;
    }
  }

  return { links, code };
}

// Resolve a relative link destination against `sourcePath`.
// Returns { ok: true, self: true } for empty file part (e.g. "?query"),
// { ok: true, path, wantsDir } for a safe in-tree path, or { ok: false } for out-of-tree / unsafe.
export function resolveLocalTarget(sourcePath, raw) {
  const cut = raw.search(/[?#]/);
  const filePart = cut === -1 ? raw : raw.slice(0, cut);
  if (filePart === "") return { ok: true, self: true };

  if (filePart.includes("\\") || /%5c/i.test(filePart) || /%00/i.test(filePart)) return { ok: false };

  let decoded;
  try {
    decoded = decodeURIComponent(filePart);
  } catch {
    return { ok: false };
  }

  if (!decoded || decoded.includes("\\") || decoded.includes("\0") || decoded.startsWith("/") || decoded.startsWith("~") || WINDOWS_DRIVE.test(decoded)) {
    return { ok: false };
  }

  const wantsDir = decoded.endsWith("/");
  const baseDir = path.posix.dirname(sourcePath);
  const joined = baseDir === "." ? decoded : `${baseDir}/${decoded}`;
  let normalized = path.posix.normalize(joined);
  if (normalized.endsWith("/") && normalized.length > 1) normalized = normalized.slice(0, -1);

  if (normalized === "" || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return { ok: false };
  }
  if (!isCanonicalSafePath(normalized)) return { ok: false };

  return { ok: true, self: false, path: normalized, wantsDir };
}

function buildSample({ repository, sha, observedAt, sourcePath, line, targetPath }) {
  const symbol = `link:${sha256Hex(targetPath).slice(0, 16)}`;
  const checkId = `check:${sha256Hex(JSON.stringify([sha, sourcePath, targetPath])).slice(0, 16)}`;
  const rec = {
    v: `${SAMPLE_VERSION.major}.${SAMPLE_VERSION.minor}`,
    kind: SAMPLE_KIND,
    source: DETECTOR_ID,
    domain: "docs",
    size: "unknown",
    repository,
    detector: { id: DETECTOR_ID, version: DETECTOR_VERSION },
    class: SAMPLE_CLASS,
    target: { path: sourcePath, line, symbol },
    evidence: [checkId],
    observation: { at: observedAt, revision: sha },
    input: { kind: "git.tree", v: 1 },
  };
  rec.id = sampleId(rec);
  const checked = validateSample(rec);
  if (!checked.ok) throw new Error(`invalid sample for ${sourcePath}:${line}: ${checked.errors.join("; ")}`);
  return checked.sample;
}

const emptyCounts = () => ({
  files: 0,
  links: 0,
  missing: 0,
  external: 0,
  code: 0,
  fragmentOnly: 0,
  rootAbsolute: 0,
  outOfTree: 0,
  truncated: 0,
});

// Scans docs/ and workflow/spec/ Markdown files at `revision` and returns delivery samples for missing local targets.
export function scanLinks({ root = process.cwd(), revision = "HEAD", repository, now, budget = null, ctx = null, limits = {} } = {}) {
  if (typeof repository !== "string" || !REPO.test(repository)) throw new Error("repository must be owner/name");
  const observedAt = resolveInstant(now);

  const sha = resolveRevision(root, revision);
  if (!sha) {
    return { revision: null, complete: false, reason: "stale-revision", counts: emptyCounts(), samples: [], targets: [] };
  }

  const localBudget = ctx ? null : budget ?? createBudget(resolveLimits(limits));
  const lim = budget ? budget.limits : localBudget ? localBudget.limits : resolveLimits(limits);
  const cov = ctx?.coverage ?? { files: 0, records: 0, bytes: 0, missing: 0, invalid: 0, truncated: 0, afterCutoff: 0, nulled: 0 };
  const take = ctx ? () => ctx.take() : () => localBudget.take(cov);
  const signal = ctx?.signal ?? null;

  const fullTree = listTree(root, sha);
  const treeFiles = new Set(fullTree);
  const treeDirs = new Set();
  for (const p of fullTree) {
    let idx = p.indexOf("/");
    while (idx !== -1) {
      treeDirs.add(p.slice(0, idx));
      idx = p.indexOf("/", idx + 1);
    }
  }

  const mdFiles = listTree(root, sha, SCAN_ROOTS).filter((p) => p.endsWith(".md") && isCanonicalSafePath(p));
  const counts = emptyCounts();
  const samples = [];
  const targets = [];
  let bytesRead = 0;
  let incompleteReason = null;

  for (const filePath of mdFiles) {
    if (signal?.aborted) {
      incompleteReason = String(signal.reason ?? "cancelled");
      break;
    }

    if (!take()) {
      counts.truncated++;
      incompleteReason = incompleteReason ?? "budget:truncated";
      break;
    }

    const size = blobSize(root, sha, filePath);
    if (size > lim.maxFileBytes || bytesRead + size > lim.maxBytes) {
      counts.truncated++;
      cov.truncated++;
      incompleteReason = incompleteReason ?? "budget:truncated";
      continue;
    }

    const text = readBlob(root, sha, filePath, lim.maxFileBytes);
    bytesRead += size;
    cov.bytes += size;
    cov.files++;
    counts.files++;

    const extracted = extractLinks(text);
    counts.code += extracted.code;

    for (const link of extracted.links) {
      counts.links++;
      if (link.kind === "external") {
        counts.external++;
        continue;
      }
      if (link.kind === "fragmentOnly") {
        counts.fragmentOnly++;
        continue;
      }
      if (link.kind === "rootAbsolute") {
        counts.rootAbsolute++;
        continue;
      }

      const resolved = resolveLocalTarget(filePath, link.raw);
      if (!resolved.ok) {
        counts.outOfTree++;
        continue;
      }
      if (resolved.self) continue;

      const exists = resolved.wantsDir ? treeDirs.has(resolved.path) : treeFiles.has(resolved.path) || treeDirs.has(resolved.path);
      if (!exists) {
        counts.missing++;
        samples.push(buildSample({ repository, sha, observedAt, sourcePath: filePath, line: link.line, targetPath: resolved.path }));
        // The target is document text: a private-looking name is listed by hash only, as in the sample symbol.
        const target = privateContent(`/${resolved.path}`).length ? `redacted:${sha256Hex(resolved.path).slice(0, 16)}` : resolved.path;
        targets.push({ source: filePath, line: link.line, target });
      }
    }
  }

  // Re-resolve the revision at the end: if a ref moved during the scan, drop all samples and mark stale.
  const endSha = resolveRevision(root, revision);
  if (endSha !== sha) {
    return { revision: sha, complete: false, reason: "stale-revision", counts: emptyCounts(), samples: [], targets: [] };
  }

  const complete = incompleteReason === null;
  return {
    revision: sha,
    complete,
    ...(complete ? {} : { reason: incompleteReason }),
    counts,
    samples,
    targets,
  };
}

// Eva collector factory for scripts/eva/run.mjs (runCollectors).
export function docLinksCollector({ root = process.cwd(), revision = "HEAD", repository, now, budget = null, limits = {} } = {}) {
  return {
    id: DETECTOR_ID,
    version: DETECTOR_VERSION,
    run(ctx) {
      return scanLinks({ root, revision, repository, now, budget, ctx, limits });
    },
  };
}
