// npm run bench:tabs [-- --runs N] [-- --ref <git ref>] [-- --repo <owner/name>] [-- --tabs <a,b>] [-- --out <dir>]
// Times the reads that each board tab starts on open (reads.mjs), through the board server's own read path
// (harness.ts), against a real checkout and its engine state. Each tab runs N times (default 5): every run is a new
// process (cold) that then opens the tab a second time (warm). With --ref the same reads also run on that commit in a
// temporary worktree, and the table shows before (ref) and after (tree). Writes <out>/tabs.json and <out>/tabs.md
// (default .apm/tmp/bench-tabs). See docs/development.md "Tab open benchmark".
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ignore } from "../../shared/ignore.mjs";
import { identitySettings } from "../../workflow/lib/config.mjs";
import { resolveGhLogin, WRAPPER_DIR } from "../../workflow/lib/identity.mjs";
import { renderBytes, renderFirst, renderHeader, renderNotes, renderTable, summarize } from "./format.mjs";
import { IDENTITY_MODES, resolveBenchIdentity } from "./identity.mjs";
import { FIRST_CONTENT, readsOfTab, SHELL, TAB_NAMES, TABS, WORKER_READS } from "./reads.mjs";
import { remoteRepo } from "../../server/logic.ts";
import { primaryOf, readRepoRegistry } from "../../server/stats.ts";

const exec = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const USAGE = "usage: npm run bench:tabs [-- --runs N] [-- --ref <git ref>] [-- --repo <owner/name>] [-- --tabs <a,b>] [-- --out <dir>] [-- --identity <auto|person|app>]";

const args = { runs: 5, identity: "auto" };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i], v = argv[i + 1];
  if (a === "--runs" && /^[1-9]\d*$/.test(v ?? "")) { args.runs = Number(v); i++; }
  else if (a === "--ref" && v) { args.ref = v; i++; }
  else if (a === "--repo" && /^[\w.-]+\/[\w.-]+$/.test(v ?? "")) { args.repo = v; i++; }
  else if (a === "--tabs" && v) { args.tabs = v.split(",").map((s) => s.trim()).filter(Boolean); i++; }
  else if (a === "--out" && v) { args.out = v; i++; }
  else if (a === "--identity" && IDENTITY_MODES.includes(v)) { args.identity = v; i++; }
  else { console.error(`unknown or incomplete argument ${a}\n${USAGE}`); process.exit(2); }
}
const tabs = args.tabs ?? TAB_NAMES;
const unknown = tabs.filter((t) => !TAB_NAMES.includes(t));
if (unknown.length) { console.error(`unknown tab ${unknown.join(", ")}; the tabs are ${TAB_NAMES.join(", ")}\n${USAGE}`); process.exit(2); }

const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();

// The repository and its checkout: --repo through the machine's repository registry, else this tree's origin.
async function resolveTarget() {
  if (args.repo) {
    const listed = (await readRepoRegistry())[args.repo.toLowerCase()];
    const checkout = listed ? await primaryOf(listed) : null;
    if (!checkout) throw new Error(`no checkout of ${args.repo} in the repository registry (apm-flow repos)`);
    return { repo: args.repo, checkout };
  }
  const repo = remoteRepo(git(root, "remote", "get-url", "origin"));
  if (!repo) throw new Error("origin of this checkout is not a GitHub repository; pass --repo <owner/name>");
  return { repo, checkout: (await primaryOf(root)) ?? root };
}

const versionOf = (dir) => {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).version ?? null; } catch { return null; }
};

// Every tab, `runs` times, each run a new process. With two sides, run i of the tree and run i of the ref follow each
// other, so a change in the load of the machine hits both sides alike. Returns one summary map per side.
//
// One failed run (a crash or the timeout) is dropped from the median and reported as a warning. A side is failed for a tab
// only when no run gave a result, and n/a when the root lacks a module the harness needs.
const children = new Set();
async function childRun(side, target, tab) {
  const payload = JSON.stringify({ root: side.root, cli: path.join(side.root, "bin/apm-flow.mjs"), repo: target.repo, checkout: target.checkout, tab });
  const p = exec(process.execPath, ["--experimental-strip-types", "--no-warnings", path.join(root, "scripts/bench-tabs/child.ts"), payload], { cwd: root, env: childEnv, timeout: 5 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  children.add(p.child);
  try {
    return JSON.parse((await p).stdout.trim().split("\n").at(-1));
  } finally {
    children.delete(p.child);
  }
}

async function measure(sides, target) {
  const outs = sides.map(() => ({}));
  for (const tab of tabs) {
    const names = readsOfTab(tab).map((r) => r.name);
    const usesWorker = names.some((n) => WORKER_READS.has(n));
    const runs = sides.map(() => []);
    const failed = sides.map(() => []);
    const na = sides.map(() => null);
    for (let i = 0; i < args.runs; i++) {
      for (const [s, side] of sides.entries()) {
        if (na[s]) continue;
        process.stderr.write(`${side.label} ${tab} run ${i + 1}/${args.runs}\n`);
        try {
          const parsed = await childRun(side, target, tab);
          if (parsed.fatal?.na) na[s] = parsed.fatal.message;
          else if (parsed.fatal) failed[s].push(`run ${i + 1} failed: ${parsed.fatal.message}`);
          else runs[s].push(parsed);
        } catch (e) {
          failed[s].push(`run ${i + 1} failed: ${String(e.stderr || e.message).trim().split("\n").at(-1)}`);
        }
      }
    }
    for (const s of sides.keys()) {
      const why = na[s] ?? failed[s].at(-1);
      if (na[s] || !runs[s].length) {
        outs[s][tab] = { cold: null, warm: null, slowest: null, bytes: null, reads: [], skipped: [], na: na[s] ? names.map((name) => ({ name, why })) : [], errors: na[s] ? [] : names.map((name) => ({ name, why })), warnings: [] };
        continue;
      }
      const warnings = [...failed[s]];
      // A worker read that left no live worker went through the one-run CLI fallback: warm is then not a warm worker.
      const noWorker = runs[s].filter((r) => r.workers === 0);
      if (usesWorker && noWorker.length) warnings.push(`no warm worker served the reads in ${noWorker.length} of ${runs[s].length} runs${noWorker[0].log?.[0] ? ` (${noWorker[0].log[0]})` : ""}`);
      outs[s][tab] = summarize(runs[s], names, warnings, FIRST_CONTENT[tab]);
    }
  }
  return outs;
}

// Ends the child processes and removes the --ref worktree. It runs at the end, and on SIGINT and SIGTERM, which skip `finally`.
let refDir = null;
function cleanup() {
  for (const c of children) c.kill();
  if (!refDir) return;
  const dir = refDir;
  refDir = null;
  try { execFileSync("git", ["worktree", "remove", "--force", dir], { cwd: root, stdio: "ignore" }); } catch (e) { ignore("the folder is removed below and the worktree record is pruned", e); }
  fs.rmSync(dir, { recursive: true, force: true });
  try { execFileSync("git", ["worktree", "prune"], { cwd: root, stdio: "ignore" }); } catch (e) { ignore("a record that stays is pruned by the next git gc", e); }
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { cleanup(); process.exit(130); });

const target = await resolveTarget();
const { identity, env: childEnv } = resolveBenchIdentity({
  mode: args.identity,
  env: process.env,
  probeLogin: () => resolveGhLogin({ cwd: root }),
  repoUsesApp: () => { try { return identitySettings(root)?.identity === "app"; } catch { return false; } },
  wrapperDir: WRAPPER_DIR,
});
const out = path.resolve(root, args.out ?? ".apm/tmp/bench-tabs");
fs.mkdirSync(out, { recursive: true });

// Measures the tree against a detached worktree of `sha`. `refDir` is set first so the signal handler sees it.
async function measureAgainstRef(sha) {
  fs.mkdirSync(path.join(root, ".apm/tmp"), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, ".apm/tmp/bench-ref-"));
  try {
    refDir = dir;
    execFileSync("git", ["worktree", "add", "--detach", "--force", dir, sha], { cwd: root, stdio: "ignore" });
    fs.symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
    return await measure([{ label: "tree", root }, { label: "ref", root: dir }], target);
  } finally {
    cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let tree, base = null, refSha = null;
try {
  if (args.ref) {
    refSha = git(root, "rev-parse", "--verify", `${args.ref}^{commit}`);
    [tree, base] = await measureAgainstRef(refSha);
  } else {
    [tree] = await measure([{ label: "tree", root }], target);
  }
} finally {
  cleanup();
}

// The worktree is gone by now: read the ref's package.json from git.
function refVersion() {
  try { return JSON.parse(git(root, "show", `${refSha}:package.json`)).version ?? null; } catch { return null; }
}
const meta = {
  repo: target.repo,
  runs: args.runs,
  machine: `${os.cpus()[0]?.model ?? "unknown cpu"} x${os.cpus().length}, ${os.platform()} ${os.arch()}, ${Math.round(os.totalmem() / 2 ** 30)} GiB`,
  node: process.version,
  identity,
  tree: { commit: git(root, "rev-parse", "HEAD"), cli: "bin/apm-flow.mjs", version: versionOf(root) },
  ref: args.ref ? { ref: args.ref, commit: refSha, cli: "bin/apm-flow.mjs", version: refVersion() } : null,
};

const table = renderTable(tabs, tree, base);
const first = renderFirst(tabs, tree, base);
const kinds = new Map([...SHELL, ...TABS.flatMap((t) => t.reads)].map((r) => [r.name, r.kind]));
const bytes = renderBytes(tabs, tree, base, (name) => kinds.get(name));
const notes = renderNotes(tabs, [["tree", tree], ...(base ? [["ref", base]] : [])]);
const md = [
  ...renderHeader(meta),
  "",
  table,
  ...(first ? ["", first] : []),
  "",
  "Bytes of the answer of each RPC read and of the first event of each subscription (UTF-8 JSON, cold, median of the runs); the tab total is the sum of its reads.",
  "",
  bytes,
  ...(notes ? ["", notes] : []),
  "",
].join("\n");
fs.writeFileSync(path.join(out, "tabs.md"), md);
fs.writeFileSync(path.join(out, "tabs.json"), `${JSON.stringify({ meta, tree, base }, null, 2)}\n`);
console.log(md);
console.log(`tabs.md, tabs.json -> ${path.relative(root, out) || out}`);
const failed = [tree, base].some((side) => side && Object.values(side).some((s) => s.errors.length));
process.exit(failed ? 1 : 0);
