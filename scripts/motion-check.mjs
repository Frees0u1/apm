// npm run motion-check [-- --page <repo-relative html> --action "click:sel" --viewport 390x844 --audit]
// Runs motion_check.mjs of the oil-motion-effect skill on a page: the client page that the screenshot renderer builds,
// or a repo-relative HTML file given with --page (for example a docs/design prototype). Output goes to .apm/tmp/motion.
// Exit codes: 0 no severe finding, 1 severe finding, 2 usage error or the skill is not installed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SKILL = "oil-motion-effect";
const SCRIPT = path.join("scripts", "motion_check.mjs");

// The skill folders to try, in order: the env override, the shared agents folder, then the provider skill folders.
export function skillCandidates({ env = process.env, home = os.homedir() } = {}) {
  const list = [];
  if (env.OIL_MOTION_EFFECT) list.push(env.OIL_MOTION_EFFECT);
  for (const dir of [".agents", ".claude", ".codex"]) list.push(path.join(home, dir, "skills", SKILL));
  return list;
}

// The first candidate that holds motion_check.mjs, or null.
export function findSkillScript(opts = {}) {
  const exists = opts.exists || fs.existsSync;
  for (const dir of skillCandidates(opts)) {
    const file = path.join(dir, SCRIPT);
    if (exists(file)) return file;
  }
  return null;
}

export const MISSING_MESSAGE = `motion-check: the ${SKILL} skill is not installed (set OIL_MOTION_EFFECT to its folder, or install it).`;

function main(argv) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const script = findSkillScript();
  if (!script) { console.error(MISSING_MESSAGE); return 2; }
  const rest = [];
  let page = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--page") page = argv[++i];
    else rest.push(argv[i]);
  }
  const out = path.join(root, ".apm/tmp/motion");
  fs.mkdirSync(out, { recursive: true });
  if (page) {
    if (!page || path.isAbsolute(page) || page.split(/[\\/]/).includes("..")) { console.error("motion-check: --page takes a repo-relative path."); return 2; }
    page = path.join(root, page);
    if (!fs.existsSync(page)) { console.error(`motion-check: page not found: ${path.relative(root, page)}`); return 2; }
  } else {
    // The renderer keeps its build folder (.apm/tmp/shots-*/build) when APM_KEEP_BUILD is set.
    const before = new Set(fs.readdirSync(path.join(root, ".apm/tmp")));
    const shots = spawnSync(process.execPath, [path.join(root, "scripts/screenshots/run.mjs"), "--views", "tasks", "--sizes", "wide", "--themes", "light", "--out", path.join(out, "shots")], { cwd: root, env: { ...process.env, APM_KEEP_BUILD: "1" }, stdio: ["ignore", "ignore", "inherit"] });
    if (shots.status !== 0) { console.error("motion-check: the screenshot renderer failed."); return 2; }
    const made = fs.readdirSync(path.join(root, ".apm/tmp")).filter((n) => n.startsWith("shots-") && !before.has(n));
    if (!made.length) { console.error("motion-check: the renderer left no build."); return 2; }
    page = path.join(root, ".apm/tmp", made[0], "build", "index.html");
  }
  const r = spawnSync(process.execPath, [script, page, "--out", out, ...rest], { cwd: root, stdio: "inherit" });
  return r.status ?? 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
