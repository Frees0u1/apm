// The Docs view reads the tracked Markdown files of a repository's checkout on this host (docs/design.md 11).
// The server reads only files `git ls-files` names, and only when their real path stays inside the checkout.
// Every outside call is a dependency, so tests run it with fakes.
import { sep } from "node:path";

// A file larger than this is refused: the view renders text, and a huge file would stall the board.
export const DOCS_MAX_BYTES = 1_000_000;

export type DocsDeps = {
  // stdout of `git -C <cwd> ls-files -z -- '*.md'`; rejects when the directory is not a checkout.
  tracked(cwd: string): Promise<string>;
  realpath(path: string): Promise<string>;
  size(path: string): Promise<number>;
  readFile(path: string): Promise<string>;
  join(...parts: string[]): string;
};

const refuse = (path: string, why: string) => new Error(`Can't read ${path}: ${why}.`);

export function createDocs(deps: DocsDeps) {
  async function list(checkout: string): Promise<string[]> {
    const out = await deps.tracked(checkout);
    return out.split("\0").filter((p) => p.endsWith(".md")).sort();
  }

  async function read(checkout: string, path: string): Promise<{ path: string; text: string }> {
    if (!path.endsWith(".md")) throw refuse(path, "it is not a Markdown file");
    if (path.includes("\0") || path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:/.test(path) || path.split(/[\\/]/).includes("..")) {
      throw refuse(path, "the path must be relative and stay inside the repository");
    }
    if (!(await list(checkout)).includes(path)) throw refuse(path, "it is not a tracked file of the repository");
    // A tracked file that is missing from the work tree (deleted, not committed) fails here; the error names no host path.
    const [root, file] = await Promise.all([deps.realpath(checkout), deps.realpath(deps.join(checkout, path))]).catch(() => { throw refuse(path, "it is not in the checkout"); });
    if (!file.startsWith(root.endsWith(sep) ? root : root + sep)) throw refuse(path, "it resolves outside the repository");
    if ((await deps.size(file)) > DOCS_MAX_BYTES) throw refuse(path, `it is larger than ${DOCS_MAX_BYTES / 1_000_000} MB`);
    return { path, text: await deps.readFile(file) };
  }

  return { list, read };
}
