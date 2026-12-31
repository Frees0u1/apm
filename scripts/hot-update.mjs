#!/usr/bin/env node
// Local hot update after a merge: puts this checkout on a clean, up-to-date main, packs it with local git, builds the
// stamped Paseo plugin copy, and only then quiets the engine (`apm-flow engine quiesce --wait`: no tick runs a step, the
// running one ends) while it reinstalls the global apm-flow, updates every installed skill set, syncs labels and reloads
// the plugin. The engine ticks with the global apm-flow, so the install is what updates it; the quiet window keeps a
// tick from loading a half-installed package or running before the skills are restamped. Running agents live in the
// Paseo daemon and are not touched.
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
import { realPath } from "../workflow/lib/paths.mjs";
import { discoverableProviders } from "../workflow/lib/providers.mjs";
import { inspectCheckout, readRegistry } from "../workflow/lib/repos.mjs";
import { checkRegisteredConfigs, formatRegisteredConfigs, runConfigCheck } from "./lib/registry-config-check.mjs";
import { treeState } from "./lib/tree-state.mjs";
import { shortSha } from "../shared/helpers.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const { values } = parseArgs({ options: { pr: { type: "string" }, "dry-run": { type: "boolean" } } });
const dry = Boolean(values["dry-run"]);

// The quiesce marker is lifted on every way out once it is set: the marker also expires by itself (--for).
let quiet = null; // a function that lifts the marker, while it is set
const lift = () => {
  const off = quiet;
  quiet = null;
  if (!off) return;
  try {
    off();
  } catch (e) {
    console.error(`hot-update: could not remove the quiesce marker (${e.message}); it expires on its own`);
  }
};
process.on("exit", lift); // also an uncaught error
// Node emits no "exit" for a signal: Ctrl-C or a kill lifts the marker too.
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { lift(); process.exit(130); });
const fail = (msg) => {
  console.error(`hot-update: ${msg}`);
  lift();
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
const tree = treeState(git);
if (tree.tracked.length) fail("the working tree has uncommitted changes; commit or stash them first");
if (tree.untracked.length) console.log(`note: untracked files (not packed): ${tree.untracked.join(", ")}`);
if (values.pr) {
  const state = text("gh", ["pr", "view", values.pr, "--json", "state", "--jq", ".state"]);
  if (state !== "MERGED") fail(`PR #${values.pr} is ${state}, not MERGED`);
}
if (git("rev-parse", "--abbrev-ref", "HEAD") !== "main") run("git", ["checkout", "main"]);
run("git", ["fetch", "--tags", "origin"]);
run("git", ["merge", "--ff-only", "origin/main"]);
if (!dry) {
  if (git("rev-parse", "HEAD") !== git("rev-parse", "origin/main")) fail("main is not at origin/main (local commits on main?)");
  if (treeState(git).tracked.length) fail("main is not clean after the update");
}
const head = git("rev-parse", dry ? "origin/main" : "HEAD");
console.log(`main at ${shortSha(head)}`);
// The primary checkout reads the repository config (the label list, doctor) from the recorded base commit, not from the
// working tree, so record the commit just fast-forwarded to before any later step reads it.
if (dry) console.log("$ record origin/main as the base of the repository config");
else {
  const base = refreshRepoBase(root);
  if (base.error) fail(`could not record origin/main as the base of the repository config: ${base.error}`);
  console.log(describeRefresh(base));
}

// 2. The slow builds, before the quiet window: a local pack of main (installed later) and the stamped plugin copy.
step(2, "build: pack main and stage the plugin copy (the engine keeps ticking)");
let archive = "<archive>";
if (dry) console.log("$ node scripts/pack-main.mjs");
else archive = text("node", ["scripts/pack-main.mjs"]).split("\n").at(-1);

const home = os.homedir();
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
const pluginOn = Boolean(plugin?.enabled);
// The plugin is a stamped copy of main, built here, so the board and the global CLI report one version, and the staged
// copy can run the new CLI before it is installed (the config check and the quiesce below). The engine itself ticks
// with the global CLI; it uses the plugin's bundled copy only when no global install is found.
let version = "<version>";
if (!pluginOn) console.log("the apm plugin is absent or disabled; no plugin copy is built");
else {
  // The stamp is the packed archive's version, which the global CLI reports once installed.
  if (!dry) version = JSON.parse(text("tar", ["-xOf", archive, "package/package.json"])).version;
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
}

const cliOf = (dir) => path.join(dir, "bin", "apm-flow.mjs");
const sameDir = (a, b) => realPath(a) === realPath(b);
// The config check, before anything changes: the new code validates the config here, so a key that `main` made
// invalid stops the update now ("nothing was changed"), not after the CLI and skills are swapped. `labels sync` is
// idempotent and is the command that reads the config first.
if (pluginOn) {
  // Every registered repository first: the engine ticks all of them with the new CLI, and the check is read only.
  // Refresh the recorded config base of each other registered checkout before the check, so a fix on origin's default
  // branch is read instead of a stale record. Step 1 already refreshed this checkout.
  const registered = readRegistry().repos;
  const refreshRegistered = (dir, slug) => {
    if (sameDir(dir, root)) return null;
    const res = refreshRepoBase(dir);
    if (!res.error) console.log(`${slug}: ${describeRefresh(res)}`);
    return res;
  };
  if (dry) {
    for (const r of registered) {
      if (String(r.slug).startsWith("local/") || sameDir(r.path, root)) continue;
      console.log(`$ record origin/<default branch> as the base of the repository config (${r.slug})`);
    }
  }
  console.log("$ apm-flow config check --json (staged copy, in the primary checkout of each registered repository)");
  if (dry) for (const r of registered) console.log(`  ${r.slug}: ${r.path}`);
  else {
    const exec = (args, cwd) => execFileSync("node", [cliOf(staging), ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    const result = checkRegisteredConfigs({
      entries: registered,
      inspect: (dir) => inspectCheckout(dir),
      refresh: refreshRegistered,
      check: (dir) => runConfigCheck(exec, dir),
    });
    console.log(formatRegisteredConfigs(result));
    if (result.failed.length) fail(`the config check failed in ${result.failed.length} registered repositor${result.failed.length === 1 ? "y" : "ies"}; no install, skill or plugin was changed`);
  }
  console.log("$ apm-flow labels sync (staged copy: config check; it only adds or updates labels)");
  if (!dry) {
    try {
      execFileSync("node", [cliOf(staging), "labels", "sync"], { cwd: root, stdio: "inherit" });
    } catch (e) {
      fail(`the config check failed (${e.status ? `exit ${e.status}` : e.message}); no install, skill or plugin was changed. Run \`apm-flow migrate\` if the message names it`);
    }
  }
}

// 3. The quiet window. The new CLI from the staged copy runs the command: the installed CLI may predate it.
// `engine quiesce` needs the plugin's engine: without the plugin nothing here ticks.
const quiesce = (args) => {
  const bin = [staging, pluginDir].map(cliOf).find((f) => fs.existsSync(f));
  if (!bin) throw new Error("no staged apm-flow to run `engine quiesce` with");
  execFileSync("node", [bin, "engine", "quiesce", ...args], { cwd: root, stdio: "inherit" });
};
step(3, "quiesce the engine: no tick runs a step, the running one ends");
if (!pluginOn) console.log("skipped: no plugin, no engine host");
else {
  console.log("$ apm-flow engine quiesce --for 15m --reason hot-update --wait");
  if (!dry) {
    try {
      quiesce(["--for", "15m", "--reason", "hot-update", "--wait"]);
    } catch (e) {
      fail(`could not quiesce the engine (${e.message}); nothing was changed`);
    }
    quiet = () => quiesce(["--off"]);
  }
}

// 4. The CLI: the local pack of main, installed globally.
step(4, "apm-flow: install globally");
if (ok("npm", ["ls", "-g", "paseo-apm", "--depth", "0"])) run("npm", ["uninstall", "-g", "paseo-apm"]);
run("npm", ["install", "-g", archive]);
if (!dry) {
  console.log(`apm-flow ${text("apm-flow", ["version"])}`);
  fs.rmSync(archive, { force: true });
}

// 5. Every skill set installed in a user directory, restamped by the new CLI.
step(5, "skills: update every provider installed at user scope");
const installed = dry ? discoverableProviders() : discoverableProviders().filter((p) => {
  try {
    return text("apm-flow", ["skills", "list", "--provider", p]).split("\n").some((l) => l.split("\t")[1]?.startsWith(home));
  } catch {
    return false;
  }
});
if (!installed.length) console.log("no provider has user-scope skills installed");
for (const p of installed) run("apm-flow", ["skills", "update", "--provider", p, "--scope", "user", "--force"]);

// 6. Labels.
step(6, "labels");
if (pluginOn) console.log("done above, from the staged copy");
else run("apm-flow", ["labels", "sync"]);

// 7. The plugin: swap the directory for the staged copy, then reload (the reload stops the old engine host gracefully).
step(7, "Paseo plugin: swap in the staged copy and reload");
if (!pluginOn) console.log("skipped");
else {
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

// 8. The engine ticks again.
step(8, "lift the quiesce marker");
if (!pluginOn) console.log("skipped");
else {
  console.log("$ apm-flow engine quiesce --off");
  lift();
}

// 9. The check every agent's preflight also runs, last: it compares the engine's last tick with the installed CLI, so it
// passes once a tick has run after the quiet window. A failure is reported, not fatal: the update itself is done.
step(9, "doctor");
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
  // The engine writes its version once per tick (every 30 s), so right after the quiet window doctor still reads the
  // last tick before it. Give it up to two minutes.
  for (let i = 0; i < 6 && !doctor("ignore"); i++) execFileSync("sleep", ["20"]);
  doctorOk = doctor("inherit");
}

// main must still be clean (nothing above writes to it).
if (!dry && treeState(git).tracked.length) fail("main is no longer clean");
console.log(`\nhot-update: updated${dry ? " (dry run)" : ""}${doctorOk ? "" : ", but doctor reported failures above"}. The engine starts a fresh supervisor at the next due brief, and it loads the new skills. If you run the supervisor in your own chat (a claim), the engine never replaces that chat: restart it to load the new skills.`);
process.exitCode = doctorOk ? 0 : 1;
