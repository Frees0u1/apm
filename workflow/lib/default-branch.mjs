import { spawnSync } from "node:child_process";

const heads = new Map();
const warned = new Set();

// The repository's default branch as the local clone knows it (refs/remotes/origin/HEAD), read once per checkout.
// Null when it cannot be told (no origin, or origin/HEAD never set).
export function originHead(root) {
  if (!root) return null;
  if (!heads.has(root)) {
    const r = spawnSync("git", ["-C", root, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    heads.set(root, r.status === 0 ? r.stdout.trim().replace(/^origin\//, "") || null : null);
  }
  return heads.get(root);
}

// Forget which places already warned, so a test sees each warning again.
export const resetGuessWarnings = () => warned.clear();

// `known` when set. Otherwise "main", with one warning on stderr for each `where`.
export function branchOrGuess(known, where) {
  if (known) return known;
  if (!warned.has(where)) {
    warned.add(where);
    process.stderr.write(`warning: default branch unknown (${where}); guessed "main"\n`);
  }
  return "main";
}
