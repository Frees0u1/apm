// npm run trace [-- --out <dir>] [-- --ref <git ref>] [-- --update]
// Writes the engine run trace (scenarios.mjs) of this tree to <out>/trace.jsonl (default .apm/tmp/trace). With --ref it
// also traces the ref's engine code (workflow/, shared/ extracted with git archive) into trace.base.jsonl and
// writes their unified diff to trace.diff. With --update it rewrites the saved copy, test/fixtures/engine-trace.jsonl.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runScenarios } from "./scenarios.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--update") args.update = true;
  else if (argv[i] === "--out") args.out = argv[++i];
  else if (argv[i] === "--ref") args.ref = argv[++i];
  else {
    console.error(`unknown argument ${argv[i]}\nusage: npm run trace [-- --out <dir>] [-- --ref <git ref>] [-- --update]`);
    process.exit(2);
  }
}

const out = path.resolve(root, args.out ?? ".apm/tmp/trace");
fs.mkdirSync(out, { recursive: true });
const tmpBase = path.join(root, ".apm/tmp");
fs.mkdirSync(tmpBase, { recursive: true });
const tree = await runScenarios(root, { tmpBase });
fs.writeFileSync(path.join(out, "trace.jsonl"), tree);
console.log(`trace.jsonl: ${tree.split("\n").length - 1} ticks -> ${path.join(out, "trace.jsonl")}`);

if (args.update) {
  const saved = path.join(root, "test/fixtures/engine-trace.jsonl");
  fs.mkdirSync(path.dirname(saved), { recursive: true });
  fs.writeFileSync(saved, tree);
  console.log(`saved copy rewritten: ${saved}`);
}

if (args.ref) {
  fs.mkdirSync(path.join(root, ".apm/tmp"), { recursive: true });
  const refDir = fs.mkdtempSync(path.join(root, ".apm/tmp/trace-ref-"));
  try {
    const tar = execFileSync("git", ["archive", args.ref, "workflow", "shared", "server", "package.json"], { cwd: root, maxBuffer: 1 << 28 });
    execFileSync("tar", ["-x", "-C", refDir], { input: tar });
    fs.symlinkSync(path.join(root, "node_modules"), path.join(refDir, "node_modules"));
    let base = null;
    try {
      base = await runScenarios(refDir, { tmpBase });
    } catch (e) {
      console.log(`the base (${args.ref}) cannot produce a trace: ${e.message}`);
    }
    if (base !== null) {
      fs.writeFileSync(path.join(out, "trace.base.jsonl"), base);
      const d = spawnSync("git", ["diff", "--no-index", "--no-color", "--", path.join(out, "trace.base.jsonl"), path.join(out, "trace.jsonl")], { encoding: "utf8", maxBuffer: 1 << 28 });
      fs.writeFileSync(path.join(out, "trace.diff"), d.stdout);
      console.log(d.stdout ? `trace.diff: the trace differs from ${args.ref} (${path.join(out, "trace.diff")})` : `trace.diff: identical to ${args.ref}`);
    }
  } finally {
    fs.rmSync(refDir, { recursive: true, force: true });
  }
}
