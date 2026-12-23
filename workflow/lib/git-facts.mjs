// The git questions the config and state layers ask about a checkout, answered once per process. A long-lived process
// (the warm `engine serve --stdio` worker) would otherwise start `git` again for every read. Only a successful answer is
// kept: a folder that is not a checkout yet (or has no origin yet) is asked again, so `git init` later gives the right
// answer. The repository name is the one answer that can change under a checkout (`git remote set-url`), so it is kept
// with the stat of the git config file and asked again when that file changed.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { MemoMap } from "./memo-map.mjs";

const defaultRunner = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
let runner = defaultRunner;

// Replaces the process that runs `git` (tests count the calls) and forgets every cached answer. Returns the previous runner.
export function setGitRunner(next = defaultRunner) {
  const prev = runner;
  runner = next;
  clearGitFacts();
  return prev;
}

// Bounded: blob keys grow with each commit, so the oldest answers go past the cap (they are asked again on a miss).
const FACTS_MAX = 2048;
const facts = new MemoMap(FACTS_MAX);
export const clearGitFacts = () => facts.clear();

// Forgets the answers about a folder that is gone.
const forgetGitFacts = (dir) => {
  for (const kind of ["root", "common", "origin", "primary"]) facts.delete(`${kind}\0${dir}`);
};

// The cached answer of `ask()` under `key`; a throw is not cached.
function once(key, ask) {
  if (facts.has(key)) return facts.get(key);
  const v = ask();
  facts.set(key, v);
  return v;
}

// git <args> in cwd: the trimmed output, or a throw (the error carries stderr). Not cached.
export const git = (cwd, args) => runner(cwd, args);

export const repoRoot = (cwd) => once(`root\0${cwd}`, () => git(cwd, ["rev-parse", "--show-toplevel"]));
export const gitCommonDir = (cwd) => once(`common\0${cwd}`, () => git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));

// Whether root is a primary checkout (not a linked worktree). null when it is not a git checkout at all (not cached).
export function isPrimaryCheckout(root) {
  const key = `primary\0${root}`;
  if (facts.has(key)) return facts.get(key);
  try {
    const abs = (p) => fs.realpathSync(path.resolve(root, p));
    const v = abs(git(root, ["rev-parse", "--git-dir"])) === abs(git(root, ["rev-parse", "--git-common-dir"]));
    facts.set(key, v);
    return v;
  } catch {
    return null;
  }
}

// mtime, size and inode of a file as one string ("-" when it cannot be read): git replaces its config file by rename.
export function fileStamp(file) {
  try {
    const s = fs.statSync(file, { bigint: true });
    return `${s.mtimeNs}:${s.size}:${s.ino}`;
  } catch {
    return "-";
  }
}

// The origin URL of a checkout, or null for no origin (cached while the git config file is unchanged). Throws when root
// is not a checkout (not cached).
export function originUrl(root) {
  const key = `origin\0${root}`;
  const stamp = fileStamp(path.join(gitCommonDir(root), "config"));
  // No git config file: the checkout is gone (or broken), so nothing kept about it can be trusted.
  if (stamp === "-") forgetGitFacts(root);
  const hit = facts.get(key);
  if (hit && hit.stamp === stamp) return hit.url;
  let url = null;
  try {
    url = git(root, ["remote", "get-url", "origin"]);
  } catch (e) {
    // Only "no such remote" is an answer. Any other failure (a spawn error, a killed child) is asked again next time.
    if (!/No such remote/i.test(String(e?.stderr))) throw e;
  }
  facts.set(key, { stamp, url });
  return url;
}

// A text that never changes (a file at a commit), kept under `key`; `read` returns it, a throw is not cached.
export const immutable = (key, read) => once(`blob\0${key}`, read);
