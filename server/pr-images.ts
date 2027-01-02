// The images of a PR body, and the bytes of the ones on the configured asset branch. The body is text from a PR author: a URL in
// it is never fetched as it stands. assetPath accepts one exact form, and the read path is built only from its parts.
import { base64Bytes, IMAGE_TYPES, imageTypeOf, type ImageType } from "../shared/request.ts";
import { GH_SIGNED_OUT } from "../shared/contracts.ts";
import { assetBranchErrors, DEFAULT_ASSET_BRANCH } from "../shared/config-schema.mjs";
import { sameName } from "../shared/helpers.mjs";

type PrImage = { index: number; caption: string; kind: "asset" | "link"; url: string };
type PrImageReason = "missing" | "access" | "too-large" | "not-image" | "failed";
type PrImageResult = { ok: true; mimeType: ImageType; data: string } | { ok: false; reason: PrImageReason };

// 5 MiB of bytes is about 6.7 MiB of base64, under the 8 MiB maxBuffer of gh() in server/gh.ts.
export const PR_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

const ASSET_REPO = /^https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/blob\//;

// Only the repository name is case insensitive. Match the branch literally, including slashes.
export function assetPath(url: string, repo: string, number: number, branch = DEFAULT_ASSET_BRANCH): string | null {
  const m = ASSET_REPO.exec(url);
  if (!m || !sameName(m[1], repo) || assetBranchErrors(branch).length) return null;
  const prefix = `${m[0]}${branch}/pr-${number}/`;
  const suffix = "?raw=true";
  if (!url.startsWith(prefix) || !url.endsWith(suffix)) return null;
  const file = url.slice(prefix.length, -suffix.length);
  if (!/^[A-Za-z0-9._-]+$/.test(file)) return null;
  if (file === "." || file === "..") return null;
  return file;
}

// Blanks fenced code blocks and inline code with spaces, so positions stay the same and no image inside code counts.
function withoutCode(body: string): string {
  let fence: string | null = null;
  const out = body.split("\n").map((line) => {
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence === null && f) { fence = f[1][0]; return " ".repeat(line.length); }
    if (fence !== null) {
      if (f && f[1][0] === fence && /^ {0,3}(`{3,}|~{3,})\s*$/.test(line)) fence = null;
      return " ".repeat(line.length);
    }
    return line.replace(/`[^`]*`/g, (s) => " ".repeat(s.length));
  });
  return out.join("\n");
}

const refKey = (label: string) => label.trim().replace(/\s+/g, " ").toLowerCase();
const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(tag);
  return m ? (m[1] ?? m[2] ?? "") : null;
};
const unamp = (s: string) => s.replace(/&amp;/gi, "&");

// Every image of the whole body, in body order, with its offset `at` in `text` (the body with its code blanked, same positions).
export function scanImages(body: string, repo: string, number: number, branch?: string): { text: string; images: (PrImage & { at: number })[] } {
  const text = withoutCode(body);
  const defs = new Map<string, string>();
  // Every part is bounded and no label or caption crosses a line: the body is the PR author's text, and an unbounded
  // scan from each start would take quadratic time on a crafted body.
  for (const m of text.matchAll(/^ {0,3}\[([^\]\n]{1,1000})\]:[ \t]*<?([^\s>]{1,2000})>?/gm)) defs.set(refKey(m[1]), m[2]);
  const found: { caption: string; url: string; at: number }[] = [];
  const re = /!\[([^\]\n]{0,1000})\]\(\s*<?([^)\s>]{1,2000})>?\s*(?:(?:"[^"\n]{0,1000}"|'[^'\n]{0,1000}')\s*)?\)|!\[([^\]\n]{0,1000})\]\[([^\]\n]{0,1000})\]|<img\b[^>]{0,2000}>/gi;
  for (const m of text.matchAll(re)) {
    const at = m.index;
    if (m[2] !== undefined) found.push({ caption: m[1], url: m[2], at });
    else if (m[3] !== undefined) {
      const url = defs.get(refKey(m[4] || m[3]));
      if (url) found.push({ caption: m[3], url, at });
    } else {
      const src = attr(m[0], "src");
      if (src) found.push({ caption: attr(m[0], "alt") ?? "", url: unamp(src.trim()), at });
    }
  }
  return {
    text,
    images: found.map((f, index) => ({
      index, caption: f.caption.trim(), url: f.url, at: f.at,
      kind: assetPath(f.url, repo, number, branch) ? "asset" : "link",
    })),
  };
}

// Every image of the whole body, in body order: inline, reference-style and <img> tags. Code is skipped.
export const imagesOf = (body: string, repo: string, number: number, branch?: string): PrImage[] =>
  scanImages(body, repo, number, branch).images.map(({ at: _at, ...img }) => img);

export type PrImageDeps = {
  checkRepo: (repo: string) => Promise<unknown>;
  readAssetBranch?: (repo: string) => Promise<string>;
  readBody: (repo: string, number: number) => Promise<string>;
  ghJson: <T>(args: string[]) => Promise<T>;
};
type Entry = { type?: string; size?: number; sha?: string; content?: string; encoding?: string };

const fail = (reason: PrImageReason): PrImageResult => ({ ok: false, reason });
function reasonOf(e: unknown): PrImageReason {
  const text = e instanceof Error ? e.message : String(e);
  if (text === GH_SIGNED_OUT) return "access";
  if (/HTTP 404|not found/i.test(text)) return "missing";
  if (/HTTP (401|403)|bad credentials|rate limit/i.test(text)) return "access";
  return "failed";
}

// The base64 of the file, or the reason it cannot be read. The size is checked before any download.
type Content = { content: string } | { reason: PrImageReason };
async function fileContent(deps: PrImageDeps, repo: string, number: number, file: string, branch: string): Promise<Content> {
  const entry = await deps.ghJson<Entry | Entry[]>(["api", `repos/${repo}/contents/pr-${number}/${file}?ref=${encodeURIComponent(branch)}`]);
  if (Array.isArray(entry) || entry.type !== "file") return { reason: "missing" };
  if (typeof entry.size !== "number" || entry.size > PR_IMAGE_MAX_BYTES) return { reason: "too-large" };
  if (entry.content) return entry.encoding === "base64" ? { content: entry.content } : { reason: "failed" };
  // Files over 1 MB come with no content: read the blob by its sha.
  if (!entry.sha || !/^[0-9a-f]{40}$/.test(entry.sha)) return { reason: "failed" };
  const blob = await deps.ghJson<Entry>(["api", `repos/${repo}/git/blobs/${entry.sha}`]);
  if (typeof blob.size !== "number" || blob.size > PR_IMAGE_MAX_BYTES) return { reason: "too-large" };
  return blob.encoding === "base64" && blob.content ? { content: blob.content } : { reason: "failed" };
}

// Reads image `index` of the current body of the PR. checkRepo throws for a repository the board does not list.
export async function readPrImage(deps: PrImageDeps, input: { repo: string; number: number; index: number }): Promise<PrImageResult> {
  const { repo, number, index } = input;
  await deps.checkRepo(repo);
  try {
    const branch = deps.readAssetBranch ? await deps.readAssetBranch(repo) : DEFAULT_ASSET_BRANCH;
    const image = Number.isInteger(index) ? imagesOf(await deps.readBody(repo, number), repo, number, branch)[index] : undefined;
    if (!image) return fail("missing");
    const file = image.kind === "asset" ? assetPath(image.url, repo, number, branch) : null;
    if (!file) return fail("not-image");
    const got = await fileContent(deps, repo, number, file, branch);
    if ("reason" in got) return fail(got.reason);
    const data = got.content.replace(/\s/g, "");
    if (base64Bytes(data) > PR_IMAGE_MAX_BYTES) return fail("too-large");
    const mimeType = /^[A-Za-z0-9+/]+={0,2}$/.test(data) ? imageTypeOf(data) : null;
    if (!mimeType || !IMAGE_TYPES.includes(mimeType)) return fail("not-image");
    return { ok: true, mimeType, data };
  } catch (e) {
    return fail(reasonOf(e));
  }
}
