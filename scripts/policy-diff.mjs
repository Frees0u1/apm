// npm run policy-diff [-- --ref origin/main --out .apm/tmp/policy]
// Compiles the permission policy of every role for every compiled provider, once from a base ref and once from this tree, and
// writes <out>/base/<provider>.json, <out>/tree/<provider>.json and <out>/policy.diff. Both sides run from this repository's root
// with the same config and placeholder values, so the diff shows only what the code change did. The base code is the POLICY_PATHS
// folders of the ref (scripts/policy-paths.mjs).
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COMPILED_PROVIDERS } from "../workflow/lib/policy.mjs";
import { POLICY_PATHS } from "./policy-paths.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const args = Object.fromEntries(argv.flatMap((a, i) => (a.startsWith("--") ? [[a.slice(2), argv[i + 1]]] : [])));
const ref = args.ref ?? "origin/main";
const out = path.resolve(root, args.out ?? ".apm/tmp/policy");

fs.mkdirSync(path.join(root, ".apm/tmp"), { recursive: true });
const refDir = fs.mkdtempSync(path.join(root, ".apm/tmp/policy-ref-"));
try {
  const tar = execFileSync("git", ["archive", ref, ...POLICY_PATHS], { cwd: root, maxBuffer: 1 << 28 });
  execFileSync("tar", ["-x", "-C", refDir], { input: tar });
  fs.symlinkSync(path.join(root, "node_modules"), path.join(refDir, "node_modules"));

  // Remove only what this script writes, never --out itself (it may be the root or hold the ref directory).
  for (const f of ["base", "tree", "policy.diff"]) fs.rmSync(path.join(out, f), { recursive: true, force: true });
  for (const [side, dir] of [["base", refDir], ["tree", root]]) {
    fs.mkdirSync(path.join(out, side), { recursive: true });
    for (const provider of COMPILED_PROVIDERS) {
      // Exit 1 means the compile reported problems; the output is still the policy. Any other failure (a provider the base does
      // not know, a crash) is recorded as text so the diff shows it instead of the run stopping.
      const r = spawnSync(process.execPath, [path.join(dir, "bin/apm-flow.mjs"), "permissions", "policy", "--json", "--provider", provider, "--cwd", root], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
      // The tree must compile: an error there is a failure of the change (or the checkout), never an artifact.
      if (side === "tree" && !r.stdout.trim()) throw new Error(`the tree's permissions policy for ${provider} failed: ${(r.stderr || String(r.error ?? `exit ${r.status}`)).trim()}`);
      const text = r.stdout.trim() ? r.stdout : `${JSON.stringify({ error: (r.stderr || String(r.error ?? `exit ${r.status}`)).trim() }, null, 2)}\n`;
      fs.writeFileSync(path.join(out, side, `${provider}.json`), text.endsWith("\n") ? text : `${text}\n`);
    }
  }

  // git diff --no-index exits 1 when the files differ.
  const d = spawnSync("git", ["diff", "--no-index", "--no-color", "base", "tree"], { cwd: out, encoding: "utf8", maxBuffer: 1 << 28 });
  if (d.status !== 0 && d.status !== 1) throw new Error(d.stderr || "git diff failed");
  fs.writeFileSync(path.join(out, "policy.diff"), d.stdout);
  for (const side of ["base", "tree"]) for (const p of COMPILED_PROVIDERS) console.log(path.join(out, side, `${p}.json`));
  console.log(path.join(out, "policy.diff"));
  console.log(d.stdout ? "the compiled policy differs from the base" : "the compiled policy is the same as the base");
} finally {
  fs.rmSync(refDir, { recursive: true, force: true });
}
