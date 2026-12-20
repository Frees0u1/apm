// The Docs view reads the tracked Markdown files of a repository's checkout on this host (docs/design.md 11).
// The server reads only files `git ls-files` names, and only when the file it opened is the one at a real path inside the checkout.
// Every outside call is a dependency, so tests run it with fakes.
import { sep } from "node:path";
import { ignore } from "../shared/ignore.mjs";

// A file larger than this is refused: the view renders text, and a huge file would stall the board.
export const DOCS_MAX_BYTES = 1_000_000;

// An open file. `isFile` is false for a FIFO, a device or a directory. `read` returns at most `max` bytes.
export type DocsFile = { isFile: boolean; id: string; read(max: number): Promise<Buffer>; close(): Promise<void> };
export type DocsDeps = {
  // stdout bytes of `git -C <cwd> ls-files -z -- '*.md'`; rejects when the directory is not a checkout.
  tracked(cwd: string): Promise<Buffer>;
  realpath(path: string): Promise<string>;
  // Opens without blocking and without waiting for a writer; `id` names the file that was opened (device and inode).
  open(path: string): Promise<DocsFile>;
  // The same `id` for the file a path names now.
  idOf(path: string): Promise<string>;
  join(...parts: string[]): string;
};

// A refusal carries only text that names the repository-relative path, so it is safe to show.
class Refusal extends Error {}
const refuse = (path: string, why: string) => new Refusal(`Can't read ${path}: ${why}.`);

// The one test of a name, for the list and for a read: a relative `.md` path with no `..`, NUL or drive prefix.
export const safeDocPath = (p: string) =>
  p.endsWith(".md") && !p.includes("\0") && !p.startsWith("/") && !p.startsWith("\\") && !/^[A-Za-z]:/.test(p) && !p.split(/[\\/]/).includes("..");

export function createDocs(deps: DocsDeps) {
  async function list(checkout: string): Promise<string[]> {
    const strict = new TextDecoder("utf-8", { fatal: true });
    const names: string[] = [];
    // A name that is not valid UTF-8 cannot be shown or asked for again, so it is left out.
    for (const raw of (await deps.tracked(checkout)).toString("latin1").split("\0")) {
      try { names.push(strict.decode(Buffer.from(raw, "latin1"))); } catch (e) { ignore("a tracked name that is not UTF-8 is left out of the list", e); }
    }
    return names.filter(safeDocPath).sort();
  }

  async function read(checkout: string, path: string): Promise<{ path: string; text: string }> {
    if (!path.endsWith(".md")) throw refuse(path, "it is not a Markdown file");
    if (!safeDocPath(path)) throw refuse(path, "the path must be relative and stay inside the repository");
    if (!(await list(checkout)).includes(path)) throw refuse(path, "it is not a tracked file of the repository");
    try {
      const full = deps.join(checkout, path);
      // Open first, then check the real path, then check that the open file is the file at that real path:
      // a link swapped in between makes the two differ.
      const file = await deps.open(full);
      try {
        if (!file.isFile) throw refuse(path, "it is not a regular file");
        const [root, real] = await Promise.all([deps.realpath(checkout), deps.realpath(full)]);
        if (!real.startsWith(root.endsWith(sep) ? root : root + sep)) throw refuse(path, "it resolves outside the repository");
        if ((await deps.idOf(real)) !== file.id) throw refuse(path, "it changed while it was read");
        const bytes = await file.read(DOCS_MAX_BYTES + 1);
        if (bytes.length > DOCS_MAX_BYTES) throw refuse(path, `it is larger than ${DOCS_MAX_BYTES / 1_000_000} MB`);
        return { path, text: bytes.toString("utf8") };
      } finally {
        await file.close().catch(() => {});
      }
    } catch (e) {
      // A filesystem error names the host path, so only the repository-relative path is shown.
      throw e instanceof Refusal ? e : refuse(path, "it is not readable in the checkout");
    }
  }

  return { list, read };
}
