// Markdown link lint: every relative link in a tracked Markdown file must point at a file that exists,
// and every `#fragment` into a Markdown file must match one of its heading anchors (GitHub slug rules).
// Offline: reads `git ls-files '*.md'` and the working tree only. Run by `npm run lint`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { ignore } from "../shared/ignore.mjs";
import { extractLinks, resolveLocalTarget } from "./eva/doc-links.mjs";

// Historical records keep links to files that no longer exist. They are not scanned as sources.
// Links into them are still checked. A trailing `/**` matches a whole directory.
export const EXCLUDE = ["CHANGELOG.md", "docs/workflow-kit-plan.md", "docs/design.md", "docs/architecture-v2/**"];

const PACKAGED_SPEC_ROOTS = ["workflow/spec/"];

const isExcluded = (file, exclude) => exclude.some((p) => (p.endsWith("/**") ? file.startsWith(p.slice(0, -2)) : file === p));

function globToRegex(pattern) {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return new RegExp(`${re}$`);
}

function compilePackageMatcher(entries) {
  const matchers = [];
  for (const raw of entries) {
    const entry = raw.replace(/^\.\//, "").replace(/^\/+/, "");
    if (!entry) continue;
    if (entry.endsWith("/")) {
      const dir = entry.slice(0, -1);
      matchers.push((p) => p === dir || p.startsWith(entry));
    } else if (/[*?]/.test(entry)) {
      const re = globToRegex(entry);
      matchers.push((p) => re.test(p));
    } else {
      const prefix = `${entry}/`;
      matchers.push((p) => p === entry || p.startsWith(prefix));
    }
  }
  return (p) => matchers.some((fn) => fn(p));
}

// GitHub heading slug: lowercase, drop punctuation except "-" and "_", spaces become "-".
// Code spans stay literal: strip links and tags only from the text outside them.
function slug(heading) {
  const plain = heading
    .split(/(`+[^`]*`+)/)
    .map((part, i) =>
      i % 2 === 1
        ? part.replace(/`/g, "")
        : part
            .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/<[^>]*>/g, "")
            .replace(/[*~]/g, ""),
    )
    .join("")
    .trim()
    .toLowerCase();
  return plain.replace(/[^\p{L}\p{N}\p{M}_\- ]/gu, "").replace(/ /g, "-");
}

// All anchors a Markdown text offers: heading slugs (duplicates get -1, -2) and explicit <a id|name> targets.
export function headingAnchors(text) {
  const anchors = new Set();
  const seen = new Map();
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence.char && f[1].length >= fence.len && /^\s*$/.test(line.slice(f[0].length))) fence = null;
      continue;
    }
    if (f) {
      fence = { char: f[1][0], len: f[1].length };
      continue;
    }
    const h = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (h) {
      const base = slug(h[1]);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      anchors.add(n === 0 ? base : `${base}-${n}`);
    }
    for (const m of line.matchAll(/<a\s[^>]*?\b(?:id|name)=["']([^"']+)["']/gi)) anchors.add(m[1]);
  }
  return anchors;
}

function checkLinkProblem(file, link, { files, exists, fragmentOk, checkPackaged, inPackage }) {
  if (link.kind === "external" || link.kind === "rootAbsolute") return null;
  if (link.kind === "fragmentOnly") return fragmentOk(file, link.raw) ? null : "anchor";
  const resolved = resolveLocalTarget(file, link.raw);
  if (!resolved.ok) return checkPackaged ? "unshipped" : null;
  if (resolved.self) return fragmentOk(file, link.raw) ? null : "anchor";
  if (!exists(resolved.path)) return "missing";
  if (checkPackaged && !inPackage(resolved.path)) return "unshipped";
  if (files.has(resolved.path) && !fragmentOk(resolved.path, link.raw)) return "anchor";
  return null;
}

// files: Map<path, text> of every Markdown file; exists(path): true for a tracked file or directory.
// packagedFiles: optional package.json `files` array; when set, relative links in `packagedRoots` must stay inside it.
export function checkLinks({ files, exists, exclude = EXCLUDE, packagedFiles = null, packagedRoots = PACKAGED_SPEC_ROOTS }) {
  const problems = [];
  const inPackage = Array.isArray(packagedFiles) ? compilePackageMatcher(packagedFiles) : null;
  const anchorCache = new Map();
  const anchorsOf = (p) => {
    if (!anchorCache.has(p)) anchorCache.set(p, headingAnchors(files.get(p)));
    return anchorCache.get(p);
  };
  const fragmentOk = (p, raw) => {
    const hash = raw.indexOf("#");
    if (hash === -1 || hash === raw.length - 1) return true;
    let frag = raw.slice(hash + 1);
    try {
      frag = decodeURIComponent(frag);
    } catch (e) {
      ignore("keep the raw fragment when it is not valid percent-encoding", e);
    }
    const anchors = anchorsOf(p);
    return anchors.has(frag) || anchors.has(frag.toLowerCase());
  };

  for (const [file, text] of files) {
    if (isExcluded(file, exclude)) continue;
    const checkPackaged = inPackage !== null && packagedRoots.some((root) => file.startsWith(root));
    for (const link of extractLinks(text).links) {
      const problem = checkLinkProblem(file, link, { files, exists, fragmentOk, checkPackaged, inPackage });
      if (problem) problems.push({ file, line: link.line, link: link.raw, problem });
    }
  }
  return problems;
}

function main() {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const tracked = git(["ls-files", "-z"]).split("\0").filter(Boolean);
  const trackedSet = new Set(tracked);
  const dirs = new Set();
  for (const p of tracked) for (let i = p.indexOf("/"); i !== -1; i = p.indexOf("/", i + 1)) dirs.add(p.slice(0, i));
  const files = new Map();
  for (const p of tracked.filter((f) => f.endsWith(".md"))) {
    if (fs.existsSync(`${root}/${p}`)) files.set(p, fs.readFileSync(`${root}/${p}`, "utf8"));
  }
  const pkg = JSON.parse(fs.readFileSync(`${root}/package.json`, "utf8"));
  const packagedFiles = Array.isArray(pkg.files) ? pkg.files : null;
  const problems = checkLinks({ files, exists: (p) => trackedSet.has(p) || dirs.has(p), packagedFiles });
  for (const p of problems) console.error(`${p.file}:${p.line} ${p.link} — ${p.problem}`);
  if (problems.length) process.exit(1);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
