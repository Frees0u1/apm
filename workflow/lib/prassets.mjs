// `apm-flow pr-assets push <pr> <file...>`: puts screenshots on the configured asset branch under `pr-<pr>/` and
// prints the URLs that render inline in a PR description (workflow/spec/design-review.md section 2). It works in its own
// temporary clone, so the agent's worktree is never touched and the agent writes no shell script (no mktemp, `$()` or
// rm -rf for the permission broker to stop on). The asset branch shares no history with the default branch and is never
// force-pushed: a rejected push (another agent pushed first) fetches again and retries.
import { assetBranchErrors, DEFAULT_ASSET_BRANCH } from "../../shared/config-schema.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as zlib from "node:zlib";
import { assertPublicText } from "../../server/github-privacy.mjs";

const git = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8" });
// All lines of a git error: the cause (such as the identity wrapper's own message) often comes before the last line.
const errorLines = (text) => text.trim().split("\n").map((l) => l.trim()).filter(Boolean).join(" | ");

// "owner/name" of an origin URL (https or ssh), or null.
export const slugOfUrl = (url) => /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? null;

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);

// True when the leading bytes of a file are those of the image type its extension names.
export function imageKind(buffer, ext) {
  const starts = (bytes, at = 0) => bytes.every((b, i) => buffer[at + i] === b);
  const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
  switch (ext.toLowerCase()) {
    case ".png": return starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case ".jpg":
    case ".jpeg": return starts([0xff, 0xd8, 0xff]);
    case ".gif": return starts(ascii("GIF87a")) || starts(ascii("GIF89a"));
    case ".webp": return starts(ascii("RIFF")) && starts(ascii("WEBP"), 8);
    case ".svg": {
      if (buffer.includes(0)) return false;
      let head;
      try { head = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, 4096)); } catch { return false; }
      // Skip only a BOM, white space, XML declarations, comments and a doctype; the next token must be <svg.
      head = head.replace(/^\uFEFF/, "");
      for (let prev = null; prev !== head;) {
        prev = head;
        head = head.replace(/^(?:\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\s+svg\b[^>]*>)/i, "");
      }
      return /^<svg[\s>/]/i.test(head);
    }
    default: return false;
  }
}

const inside = (root, file) => file === root || file.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function validPixels(data, pixels) {
  // The row length check only covers non-interlaced output.
  if (data[28] !== 0) return false;
  const raw = zlib.inflateSync(Buffer.concat(pixels), { maxOutputLength: 128 * 1024 * 1024 });
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[data[25]];
  const stride = 1 + Math.ceil(data.readUInt32BE(16) * channels * data[24] / 8);
  return raw.length === stride * data.readUInt32BE(20);
}

function sameDimensions(data, original) {
  return data.length >= 45 && original.length >= 24 &&
    data.subarray(16, 24).equals(original.subarray(16, 24)) &&
    data.readUInt32BE(16) && data.readUInt32BE(20);
}

// Check the complete chunk stream, including the compressed data and the end marker.
function validPng(data, original) {
  if (!imageKind(data, ".png") || !sameDimensions(data, original)) return false;
  const pixels = [];
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > data.length) return false;
    const type = data.toString("latin1", offset + 4, offset + 8);
    if (zlib.crc32 && zlib.crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) return false;
    if (offset === 8 && (type !== "IHDR" || size !== 13)) return false;
    if (offset !== 8 && type === "IHDR") return false;
    if (type === "IDAT") pixels.push(data.subarray(offset + 8, end));
    if (type === "IEND") {
      if (size !== 0 || end + 4 !== data.length || !pixels.length) return false;
      return validPixels(data, pixels);
    }
    offset = end + 4;
  }
  return false;
}

function optimizePngs(contents, names, log, run = spawnSync) {
  let missing = false;
  return contents.map((original, index) => {
    const name = names[index];
    if (path.extname(name).toLowerCase() !== ".png") return original;
    let selected = original;
    try {
      if (!missing) {
        const result = run("oxipng", ["-o", "2", "--stdout", "-"], {
          stdio: ["pipe", "pipe", "ignore"],
          input: original, timeout: 15_000, killSignal: "SIGKILL", maxBuffer: original.length,
        });
        if (result.error?.code === "ENOENT") {
          missing = true;
          log("pr-assets: oxipng is unavailable. Using the original PNG files.");
        } else if (result.status !== 0 || result.error) {
          throw new Error();
        } else if (result.stdout.length < original.length) {
          assertPublicText(result.stdout.toString("latin1"));
          if (!validPng(result.stdout, original)) throw new Error();
          selected = result.stdout;
        }
      }
    } catch {
      log("pr-assets: oxipng failed or returned an unsafe PNG. Using the original.");
    }
    log(`pr-assets: ${name}: ${original.length} bytes -> ${selected.length} bytes`);
    return selected;
  });
}

function assetOrigin(cwd) {
  const origin = git(cwd, ["remote", "get-url", "origin"]);
  if (origin.status !== 0) throw new Error("this checkout has no `origin` remote");
  const url = origin.stdout.trim();
  const slug = slugOfUrl(url);
  if (!slug) throw new Error("cannot read owner/name from origin");
  return { url, slug };
}

function checkPushInputs(branch, pr, files) {
  const errors = assetBranchErrors(branch);
  if (errors.length) throw new Error(errors[0]);
  if (!Number.isInteger(pr) || pr < 1) throw new Error("pr-assets push <pr> <file...>: <pr> is a PR number");
  if (!files.length) throw new Error("pr-assets push <pr> <file...>: name at least one file");
}

// `root` is the worktree top level; it defaults to `git rev-parse --show-toplevel` in `cwd`.
export function pushPrAssets({ cwd, pr, files, branch = DEFAULT_ASSET_BRANCH, agent = "apm", attempts = 3, log = () => {}, root, runOptimizer }) {
  checkPushInputs(branch, pr, files);
  const sources = files.map((f) => path.resolve(cwd, f));
  // Errors name the category only, never the path.
  if (!sources.every((f) => IMAGE_EXTENSIONS.has(path.extname(f).toLowerCase()))) throw new Error("pr-assets: an input is not an allowed image type (png, jpg, gif, webp, svg)");
  const top = root ?? (() => {
    const r = git(cwd, ["rev-parse", "--show-toplevel"]);
    if (r.status !== 0) throw new Error("pr-assets: run this inside the worktree");
    return r.stdout.trim();
  })();
  const realTop = fs.realpathSync(top);
  // Check every input before running the optimizer.
  const originals = sources.map((f) => {
    let real, data;
    try {
      real = fs.realpathSync(f);
      if (!fs.statSync(real).isFile()) throw new Error("not a file");
      if (!inside(realTop, real)) throw new Error("outside");
      data = fs.readFileSync(real);
    } catch (e) {
      throw new Error(e.message === "outside" ? "pr-assets: an input is outside the worktree" : "pr-assets: an input is not a readable file");
    }
    if (!imageKind(data, path.extname(f))) throw new Error("pr-assets: an input is not an allowed image type (its content does not match its extension)");
    // Scan readable metadata as a last guard. This cannot inspect rendered pixels.
    assertPublicText(data.toString("latin1"));
    assertPublicText(path.basename(f));
    return data;
  });
  const { url, slug } = assetOrigin(cwd);
  const names = sources.map((f) => path.basename(f));
  if (new Set(names).size !== names.length) throw new Error("two files share a name; rename one so neither overwrites the other");
  const contents = optimizePngs(originals, names, log, runOptimizer);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-pr-assets-"));
  try {
    let last = "";
    for (let i = 1; i <= attempts; i++) {
      // Each attempt starts from an empty clone in a folder of its own.
      const clone = path.join(dir, String(i));
      fs.mkdirSync(clone);
      git(clone, ["init", "-q"]);
      // Fetch and push run in the worktree with --git-dir: the gh and git identity wrappers take the repository from
      // the working folder, so they use the identity of this repository. In the clone folder, which has no origin and
      // no repository config, they would decide the identity for a repository named after that folder.
      const remote = (args) => git(top, ["--git-dir", path.join(clone, ".git"), ...args]);
      // The first push creates the branch: a failed fetch is carried on from an empty history.
      const fetched = remote(["fetch", "-q", url, `refs/heads/${branch}`]);
      if (fetched.status === 0) git(clone, ["checkout", "-q", "FETCH_HEAD"]);
      else if (/couldn't find remote ref/i.test(fetched.stderr)) git(clone, ["checkout", "-q", "--orphan", branch]);
      else {
        last = errorLines(fetched.stderr);
        log(`fetch attempt ${i} of ${attempts} failed: ${last}`);
        continue;
      }
      fs.mkdirSync(path.join(clone, `pr-${pr}`), { recursive: true });
      contents.forEach((data, k) => fs.writeFileSync(path.join(clone, `pr-${pr}`, names[k]), data));
      git(clone, ["add", "-A"]);
      const committed = git(clone, ["-c", "user.name=apm-flow", "-c", "user.email=apm-flow@users.noreply.github.com", "commit", "-qm", `[${agent}] Screenshots for PR #${pr}`]);
      if (committed.status !== 0 && !/nothing to commit/.test(committed.stdout + committed.stderr)) throw new Error(`commit failed: ${(committed.stderr || committed.stdout).trim()}`);
      const pushed = remote(["push", "-q", url, `HEAD:refs/heads/${branch}`]);
      if (pushed.status === 0) return names.map((n) => `https://github.com/${slug}/blob/${branch}/pr-${pr}/${n}?raw=true`);
      last = errorLines(pushed.stderr || pushed.stdout);
      log(`push attempt ${i} of ${attempts} failed: ${last}`);
      if (!/rejected|non-fast-forward|fetch first/i.test(pushed.stderr)) break;
    }
    throw new Error(`could not push to ${branch}: ${last}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
