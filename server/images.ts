// A request's images on the host (issue #57): one file per image, named by its position, so Retry gives the next
// drafting agent the same images in the same order. Kept outside the agent's working directory, which stays empty.
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IMAGE_TYPES, type ImageType, type RequestImage } from "../shared/request.ts";

const EXT: Record<ImageType, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const TYPE = Object.fromEntries(IMAGE_TYPES.map((t) => [EXT[t], t])) as Record<string, ImageType>;

export async function saveImages(dir: string, images: RequestImage[]): Promise<void> {
  // A resend replaces what an earlier attempt wrote.
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await Promise.all(images.map((img, i) => writeFile(join(dir, `${i}.${EXT[img.mimeType]}`), Buffer.from(img.data, "base64"))));
}

export async function loadImages(dir: string): Promise<RequestImage[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const files = names
    .map((name) => /^(\d+)\.([a-z]+)$/.exec(name))
    .filter((m): m is RegExpExecArray => !!m && !!TYPE[m[2]])
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  return Promise.all(files.map(async (m) => ({ mimeType: TYPE[m[2]], data: (await readFile(join(dir, m[0]))).toString("base64") })));
}
