// Figma MCP presigned bundle upload matcher for the permission broker (rule `figma-upload`).
import path from "node:path";
import { inside } from "./shell-loop.mjs";

const FIGMA_FLAGS = /^(?:--fail-with-body|--retry-connrefused|-s|-S|-sS|-Ss|--silent|--show-error)$/;
const FIGMA_CHECKSUM = /^openssl dgst -sha256 -binary (?:"([^"$`\\]+)"|'([^']+)'|([^\s"'$`\\|;&<>*?[\]{}~()!]+)) \| openssl base64 -A$/;
const FIGMA_FILE = /^file=@(?:"([^"]+)"|([^";,]+))(?:;type=[\w.+/-]+)?$/;
const FIGMA_FIELD = /^[\w.-]+=[^@<;"'\s][^;"\s]*$/;
const FIGMA_URL = /^https:\/\/blobs\.figma\.com\/[\w./%+=~-]*$/;

export function figmaUpload(tree, extras, ctx) {
  if (!ctx.worktree || tree.kind !== "simple" || tree.words[0] !== "curl" || tree.env.length || tree.redirects.length || tree.hasBrace || tree.subs.length !== 1) return false;
  if (extras.length !== 2 || extras.some((x) => x.env.length || x.redirects.length || x.hasSubstitution || x.hasBrace || x.subs.length)) return false;
  const tmp = path.join(ctx.worktree, ".apm", "tmp");
  const tmpFile = (f) => !!f && !/[$`\\*?[\]{}~]/.test(f) && !f.split("/").includes("..") && inside(path.resolve(ctx.worktree, f), tmp) && path.resolve(ctx.worktree, f) !== tmp;
  const literal = (i) => !!tree.single?.[i] || !/[$`\\*?[\]{}~]/.test(tree.words[i]);
  const w = tree.words;
  let url = 0, checksum = 0, file = null;
  for (let i = 1; i < w.length; i++) {
    const word = w[i];
    if (FIGMA_FLAGS.test(word)) continue;
    if (word === "--retry") { if (!/^\d{1,2}$/.test(w[++i] ?? "")) return false; continue; }
    if (word === "-X") { if (w[++i] !== "POST") return false; continue; }
    if (word === "--form-string") {
      i++;
      if (w[i] == null || !literal(i) || !/^[\w.-]+=/.test(w[i])) return false;
      continue;
    }
    if (word === "-F") {
      i++;
      const v = w[i];
      if (v == null) return false;
      if (/^x-amz-checksum-sha256=\$\([^()]*\)$/.test(v)) { if (!tree.subs[0].quoted || tree.single?.[i]) return false; checksum++; continue; }
      if (FIGMA_FIELD.test(v) && literal(i)) continue;
      const m = FIGMA_FILE.exec(v);
      if (!m || !literal(i) || file !== null || !tmpFile(m[1] ?? m[2])) return false;
      file = path.resolve(ctx.worktree, m[1] ?? m[2]);
      continue;
    }
    if (word.startsWith("-") || url++ || !literal(i) || !FIGMA_URL.test(word)) return false;
  }
  if (url !== 1 || checksum !== 1 || file === null) return false;
  const m = FIGMA_CHECKSUM.exec(tree.subs[0].text);
  const [dgst, b64] = extras.map((x) => x.words.join(" "));
  const read = m && (m[1] ?? m[2] ?? m[3]);
  return !!m && tmpFile(read) && path.resolve(ctx.worktree, read) === file && dgst === `openssl dgst -sha256 -binary ${read}` && b64 === "openssl base64 -A";
}
