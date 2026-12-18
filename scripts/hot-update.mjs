#!/usr/bin/env node
// Local hot update after a merge: puts this checkout on a clean, up-to-date main, packs it with local git, reinstalls
// the global apm-flow, updates every installed skill set, syncs labels, and runs the Paseo plugin from a stamped local copy of main, so the engine and the CLI report one version.
// It follows .github/apm/post-merge.md and never merges anything itself.
//
//   node scripts/hot-update.mjs [--pr <number>] [--dry-run]
//
//   --pr <number>  stop unless that pull request is already merged
//   --dry-run      print every command instead of running the ones that change something
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { describeRefresh, refreshRepoBase } from "../workflow/lib/config/repo-base.mjs";
import { discoverableProviders } from "../workflow/lib/providers.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const { values } = parseArgs({ options: { pr: { type: "string" }, "dry-run": { type: "boolean" } } });
const dry = Boolean(values["dry-run"]);

const fail = (msg) => {
  console.error(`hot-update: ${msg}`);
  process.exit(1);
};
const step = (n, title) => console.log(`\n[${n}] ${title}`);
const text = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
// A command that changes something: printed in a dry run, otherwise run with its output shown.
const run = (cmd, args, cwd = root) => {
  console.log(`$ ${[cmd, ...args].join(" ")}`);
  if (dry) return;
  try {
    execFileSync(cmd, args, { cwd, stdio: "inherit" });
  } catch (e) {
    fail(`\`${[cmd, ...args].join(" ")}\` failed${e.status ? ` (exit ${e.status})` : `: ${e.message}`}`);
  }
};
const git = (...a) => text("git", a);
const ok = (cmd, args) => {
  try {
    text(cmd, args);
    return true;
  } catch {
    return false;
  }
};

// 1. main, clean, and exactly origin/main.
step(1, "main: clean and up to date");
if (git("status", "--porcelain")) fail("the working tree has uncommitted changes; commit or stash them first");
if (values.pr) {
  const state = text("gh", ["pr", "view", values.pr, "--json", "state", "--jq", ".state"]);
  if (state !== "MERGED") fail(`PR #${values.pr} is ${state}, not MERGED`);
}
if (git("rev-parse", "--abbrev-ref", "HEAD") !== "main") run("git", ["checkout", "main"]);
run("git", ["fetch", "--tags", "origin"]);
run("git", ["merge", "--ff-only", "origin/main"]);
if (!dry) {
  if (git("rev-parse", "HEAD") !== git("rev-parse", "origin/main")) fail("main is not at origin/main (local commits on main?)");
  if (git("status", "--porcelain")) fail("main is not clean after the update");
}
const head = git("rev-parse", dry ? "origin/main" : "HEAD");
console.log(`main at ${head.slice(0, 7)}`);
// The primary checkout reads the repository config (the label list, doctor) from the recorded base commit, not from the
// working tree, so record the commit just fast-forwarded to before any later step reads it.
if (dry) console.log("$ record origin/main as the base of the repository config");
else {
  const base = refreshRepoBase(root);
  if (base.error) fail(`could not record origin/main as the base of the repository config: ${base.error}`);
  console.log(describeRefresh(base));
}

// 2. The CLI: a local pack of main, installed globally.
step(2, "apm-flow: pack main and install globally");
let archive = "<archive>";
if (dry) console.log("$ node scripts/pack-main.mjs");
else archive = text("node", ["scripts/pack-main.mjs"]).split("\n").at(-1);
if (ok("npm", ["ls", "-g", "paseo-apm", "--depth", "0"])) run("npm", ["uninstall", "-g", "paseo-apm"]);
run("npm", ["install", "-g", archive]);
if (!dry) {
  console.log(`apm-flow ${text("apm-flow", ["version"])}`);
  const dir = path.dirname(path.dirname(archive));
  if (path.basename(dir).startsWith("apm-pack-")) fs.rmSync(dir, { recursive: true, force: true });
}

// 3. Every skill set installed in a user directory, restamped by the new CLI.
step(3, "skills: update every provider installed at user scope");
const home = os.homedir();
const installed = dry ? discoverableProviders() : discoverableProviders().filter((p) => {
  try {
    return text("apm-flow", ["skills", "list", "--provider", p]).split("\n").some((l) => l.split("\t")[1]?.startsWith(home));
  } catch {
    return false;
  }
});
if (!installed.length) console.log("no provider has user-scope skills installed");
for (const p of installed) run("apm-flow", ["skills", "update", "--provider", p, "--scope", "user", "--force"]);

// 4. Labels.
step(4, "labels");
run("apm-flow", ["labels", "sync"]);

// 5. The Paseo plugin runs from a stamped copy of main, built here, so the engine (the plugin's bundled CLI) and the
// global CLI report one version. Paseo's own Git install is not used: its package.json keeps the unstamped base version,
// which makes `doctor` fail engine.version for good.
step(5, "Paseo plugin: stamped local copy of main, installed as a directory plugin");
const plugin = (() => {
  try {
    return JSON.parse(text("paseo", ["plugin", "ls", "apm", "--json"])).find((p) => p.id === "apm") ?? null;
  } catch {
    return null;
  }
})();
const pluginDir = path.join(home, ".cache", "apm", "plugin");
const staging = `${pluginDir}.next`;
const settingsDir = path.join(home, ".paseo", "plugin-settings", "apm");
const settingsKept = path.join(home, ".cache", "apm", "plugin-settings.kept");
if (!plugin || !plugin.enabled) console.log("the apm plugin is absent or disabled; skipped");
else {
  const version = dry ? "<version>" : text("apm-flow", ["version"]);
  console.log(`$ build ${staging} from main, stamped ${version}`);
  if (!dry) {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });
    const tar = `${staging}.tar`;
    git("archive", "--format=tar", "-o", tar, "HEAD");
    execFileSync("tar", ["-xf", tar, "-C", staging]);
    fs.rmSync(tar);
    for (const f of ["package.json", "package-lock.json"]) {
      const file = path.join(staging, f);
      const json = JSON.parse(fs.readFileSync(file, "utf8"));
      json.version = version;
      if (json.packages?.[""]) json.packages[""].version = version;
      fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
    }
  }
  run("npm", ["ci", "--include=dev", "--ignore-scripts"], staging);
  const installedHere = path.resolve(plugin.path) === pluginDir;
  if (!installedHere) {
    // Switching from another source (the Git install): Paseo's config entry is replaced, so keep a copy of it first.
    const backup = path.join(home, ".paseo", `config.json.bak-hot-update-${new Date().toISOString().replace(/[:.]/g, "")}`);
    console.log(`$ cp ~/.paseo/config.json ${backup}`);
    if (!dry) fs.copyFileSync(path.join(home, ".paseo", "config.json"), backup);
    // `plugin remove` also deletes the plugin's settings (the board's repositories, drafting agent, webhook), so they
    // are kept here and put back after the install.
    console.log(`$ keep ${settingsDir}`);
    if (!dry && fs.existsSync(settingsDir)) fs.cpSync(settingsDir, settingsKept, { recursive: true });
    run("paseo", ["plugin", "remove", "apm"]);
  }
  console.log(`$ replace ${pluginDir} with ${staging}`);
  if (!dry) {
    fs.rmSync(`${pluginDir}.old`, { recursive: true, force: true });
    if (fs.existsSync(pluginDir)) fs.renameSync(pluginDir, `${pluginDir}.old`);
    fs.renameSync(staging, pluginDir);
  }
  if (installedHere) run("paseo", ["plugin", "reload", "apm"]);
  else {
    run("paseo", ["plugin", "install", pluginDir, "--id", "apm"]);
    if (!dry && fs.existsSync(settingsKept)) {
      fs.rmSync(settingsDir, { recursive: true, force: true });
      fs.cpSync(settingsKept, settingsDir, { recursive: true });
      fs.rmSync(settingsKept, { recursive: true, force: true });
      console.log(`restored ${settingsDir}`);
      run("paseo", ["plugin", "reload", "apm"]);
    }
  }
  if (!dry) {
    fs.rmSync(`${pluginDir}.old`, { recursive: true, force: true });
    const after = JSON.parse(text("paseo", ["plugin", "ls", "apm", "--json"])).find((p) => p.id === "apm");
    if (after?.status !== "running") fail(`the apm plugin is ${after?.status}, not running; see: paseo plugin logs apm`);
    console.log(`plugin running from ${pluginDir} at ${version}`);
  }
}

// 6. The check every agent's preflight also runs, last: it compares the running engine with the installed CLI, so it
// can only pass once the plugin is updated. A failure is reported, not fatal: the update itself is done.
step(6, "doctor");
let doctorOk = true;
console.log("$ apm-flow doctor --offline");
if (!dry) {
  const doctor = (stdio) => {
    try {
      execFileSync("apm-flow", ["doctor", "--offline"], { cwd: root, stdio });
      return true;
    } catch {
      return false;
    }
  };
  // The engine writes its version once per tick (every 30 s), so right after the plugin restarts doctor still reads the
  // old engine's. Give it up to two minutes.
  for (let i = 0; i < 6 && !doctor("ignore"); i++) execFileSync("sleep", ["20"]);
  doctorOk = doctor("inherit");
}

// 7. main must still be clean (nothing above writes to it).
if (!dry && git("status", "--porcelain")) fail("main is no longer clean");
console.log(`\nhot-update: updated${dry ? " (dry run)" : ""}${doctorOk ? "" : ", but doctor reported failures above"}. Restart running agent sessions (the supervisor) to load the new skills.`);
process.exitCode = doctorOk ? 0 : 1;
