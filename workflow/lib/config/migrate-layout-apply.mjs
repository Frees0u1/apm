// The apply of the step `layout` of `apm-flow migrate` (section P7, step 11 of workflow/spec/config.md). planLayout
// (migrate-layout.mjs) stays read-only; this module does the writes, in this order, under settings.yml.lock:
//   1. plan again under the lock, then check that each repository loads a valid config from the planned new files;
//   2. copy each file that the step replaces into backup/<time>/ next to it;
//   3. write the machine profiles, then settings.yml, then the `rules` maps (atomic, each under its lock);
//   4. load each repository again from the written files;
//   5. switch each repository (refused when its profiles changed since the plan): move its `active` file, then its old `profiles/` folder, into the backup;
//   6. move preferences.json into the backup, after the last repository;
//   9. rename the repository file of the current checkout (working tree only, no commit).
// Until the move of its `active` file a repository reads its old files, so a failure at any point leaves every
// repository with a complete config, and a second run continues. `stage(name, detail)` is called before each phase; a
// throw from it stops the run there (the tests use it).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { applyRenamedKeys, misplacedByHome, splitKey } from "../../../shared/config-schema.mjs";
import { LEGACY_REPO_CONFIG_PATH, REPO_CONFIG_PATH } from "../../../shared/repo-config.mjs";
import { firstLine } from "../../../shared/helpers.mjs";
import { atomicWrite } from "../atomic-write.mjs";
import { listStale, planLayout } from "./migrate-layout.mjs";
import { configHome, machineProfilesDir, preferencesPath, settingsPath } from "./paths.mjs";
import { clearResolvedConfig, resolveConfig } from "./resolve.mjs";
import { replaceSettings, withSettingsLock } from "./settings.mjs";
import { withLock } from "./store.mjs";

const safeErrors = (fn) => {
  try {
    return fn().errors;
  } catch (e) {
    return [e.message];
  }
};
// `repos/<owner>/<repo>/profiles/` that an interrupted run left behind: its `active` file is already in a backup.
const backupsOf = (store) => (fs.existsSync(path.join(store.dir, "backup")) ? fs.readdirSync(path.join(store.dir, "backup")).sort() : []);
const leftoverBackup = (store) => {
  if (store.layout() !== "machine" || !fs.existsSync(store.profilesDir)) return null;
  return backupsOf(store).reverse().find((t) => fs.existsSync(path.join(store.dir, "backup", t, "active"))) ?? null;
};

// What the step still has to do: the repositories of the old layout, an old profiles folder left by an interrupted run,
// preferences.json and the rename in the current checkout.
export function layoutWork(store, plan) {
  const stores = [...store.repositories().values()];
  return {
    legacy: stores.filter((s) => s.layout() === "legacy").map((s) => s.slug).sort(),
    leftover: stores.filter((s) => leftoverBackup(s)).map((s) => s.slug).sort(),
    preferences: fs.existsSync(preferencesPath(store.env)),
    rename: Boolean(plan.checkout?.rename),
  };
}
export const hasLayoutWork = (w) => Boolean(w.legacy.length || w.leftover.length || w.preferences || w.rename);

// Moves a file or folder into a backup folder (created when needed).
function moveInto(from, dir, name = path.basename(from)) {
  fs.mkdirSync(dir, { recursive: true });
  fs.renameSync(from, path.join(dir, name));
}
function copyInto(from, dir, name = path.basename(from)) {
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(from, path.join(dir, name), { recursive: true });
}

// Removes the keys of the old repository file whose home is another file and renames it. The comments stay.
function renamedDocument(from, checkout) {
  const doc = YAML.parseDocument(fs.readFileSync(from, "utf8"));
  if (doc.errors.length) throw new Error(`${LEGACY_REPO_CONFIG_PATH}: not valid YAML: ${firstLine(doc.errors[0])}`);
  for (const { key } of checkout.removed) {
    const at = splitKey(key);
    doc.deleteIn(at);
    // A mapping that the removal left empty goes too.
    for (let n = at.length - 1; n >= 1; n--) {
      const node = doc.getIn(at.slice(0, n), true);
      if (!YAML.isMap(node) || node.items.length) break;
      doc.deleteIn(at.slice(0, n));
    }
  }
  const left = misplacedByHome(applyRenamedKeys(doc.toJS() ?? {}).raw, "repo");
  if (left.length) throw new Error(`${LEGACY_REPO_CONFIG_PATH} was not renamed: it still holds ${left.join(", ")}, whose home is not ${REPO_CONFIG_PATH}`);
  return doc;
}

function renameCheckout(store, checkout) {
  const from = path.join(store.root, LEGACY_REPO_CONFIG_PATH);
  const to = path.join(store.root, REPO_CONFIG_PATH);
  if (!checkout.rename || !fs.existsSync(from) || fs.existsSync(to)) return null;
  const text = String(renamedDocument(from, checkout));
  atomicWrite(to, text.trim() ? `${text.trimEnd()}\n` : "{}\n");
  fs.rmSync(from);
  return { from: LEGACY_REPO_CONFIG_PATH, to: REPO_CONFIG_PATH, removed: checkout.removed.map((r) => r.key) };
}

// Applies the step. Returns { status: "nothing" | "refused" | "applied", plan, ... }. A failure throws, after the
// phases before it are complete (see the header).
export function applyLayout(store, { answers = {}, gh, now = () => Date.now(), by, stage = () => {} } = {}) {
  // GitHub is slow and a lock is reclaimed after 10 s, so the list of stale branches is read before the lock. The locked part is local file work.
  const stale = listStale(gh);
  return withSettingsLock(store.env, () => applyLocked(store, { answers, stale, now, by, stage }));
}

// A repository of the old layout is changed by its own writers (profile set, use, the board) under its repository lock, not
// under settings.yml.lock. The fingerprint of `active` and of each local profile tells the switch that one of them changed
// after the plan read it.
function fingerprint(store) {
  const hash = crypto.createHash("sha256");
  const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file) : "");
  hash.update(read(store.activeFile));
  for (const name of store.localProfiles()) hash.update(`\0${name}\0`).update(read(store.profileFile(name)));
  return hash.digest("hex");
}

function applyLocked(store, { answers, stale, now, by, stage }) {
  clearResolvedConfig();
  const plan = planLayout(store, { answers, stale });
  const work = layoutWork(store, plan);
  if (!hasLayoutWork(work)) return { status: "nothing", plan };
  if (!plan.ready) return { status: "refused", plan };

  const env = store.env;
  const stores = [...store.repositories().values()].sort((a, b) => a.slug.localeCompare(b.slug));
  const bySlug = new Map(stores.map((s) => [s.slug, s]));
  const legacy = stores.filter((s) => work.legacy.includes(s.slug));
  const planned = { settings: plan.settings.target, profiles: Object.fromEntries(plan.profiles.map((p) => [p.name, p.part])) };
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
  const seen = new Map(legacy.map((s) => [s.slug, fingerprint(s)]));

  // 1. Preflight. An error that the repository already has in its current layout is not this step's: only a new one counts.
  stage("preflight");
  const baseline = new Map(stores.map((s) => [s.slug, safeErrors(() => resolveConfig(s, { runtime: false }))]));
  const check = (pending) => {
    const errors = [];
    for (const s of stores) {
      s.pendingLayout = pending(s);
      try {
        if (s.slug === store.slug && plan.checkout.rename) {
          const file = path.join(s.root, REPO_CONFIG_PATH);
          const raw = renamedDocument(path.join(s.root, LEGACY_REPO_CONFIG_PATH), plan.checkout).toJS() ?? {};
          s.pendingLayout.repo = { raw, file, rel: REPO_CONFIG_PATH };
        }
        for (const e of safeErrors(() => resolveConfig(s, { runtime: false }))) if (!baseline.get(s.slug).includes(e)) errors.push(`${s.slug}: ${e}`);
      } finally {
        s.pendingLayout = null;
      }
    }
    return errors;
  };
  const before = check((s) => ({ ...planned, rules: plan.rules[s.slug] }));
  if (before.length) throw new Error(`nothing was written. The new files would not load:\n- ${before.join("\n- ")}`);

  // 2. Backup of each file that a write replaces.
  stage("backup");
  const homeBackup = path.join(configHome(env), "backup", stamp);
  const settingsFile = settingsPath(env);
  if (fs.existsSync(settingsFile)) copyInto(settingsFile, homeBackup);
  for (const t of plan.profiles) {
    const file = path.join(machineProfilesDir(env), `${t.name}.yml`);
    if (t.exists && fs.existsSync(file)) copyInto(file, path.join(homeBackup, "profiles"));
  }
  for (const slug of Object.keys(plan.rules)) {
    const s = bySlug.get(slug);
    if (fs.existsSync(s.permissionsFile)) copyInto(s.permissionsFile, path.join(s.dir, "backup", stamp));
  }

  // 3. Writes. The lock order is fixed: settings (held), then the profiles folder, then a repository folder.
  // The profiles come first: no file names them until settings.yml selects them, so a stop between two writes leaves a
  // repository of the new layout with the selection it had.
  stage("write");
  const written = [];
  withLock(machineProfilesDir(env), () => {
    for (const t of plan.profiles) {
      if (t.exists) continue;
      const file = path.join(machineProfilesDir(env), `${t.name}.yml`);
      if (fs.existsSync(file)) continue;
      atomicWrite(file, `# Machine profile ${t.name}, moved by apm-flow migrate.\n${YAML.stringify(t.part)}`);
      written.push(`profiles/${t.name}.yml`);
    }
  });
  stage("settings");
  if (replaceSettings(plan.settings.target, { env, locked: true }).written) written.push("settings.yml");
  for (const [slug, rules] of Object.entries(plan.rules)) if (bySlug.get(slug).writeLocalRules(rules, { by })) written.push(`${slug}: permissions.yml`);
  clearResolvedConfig();

  // 4. Each repository, read again from the written files as the new layout.
  stage("reload", { written });
  const after = check(() => ({}));
  if (after.length) throw new Error(`stopped before the switch; every repository still reads its old files. The written files do not load:\n- ${after.join("\n- ")}`);

  // 5. The switch. A repository whose `active` file moved already reads the new files; its old profiles folder follows.
  const unchanged = (s) => {
    if (fingerprint(s) !== seen.get(s.slug)) throw new Error(`${s.slug}: its profiles or its active file changed while the step ran, so it was not switched (it still reads its old files). Run the command again`);
  };
  // All repositories first, so a change in the last one stops the run before any switch.
  for (const s of legacy) unchanged(s);
  const switched = [];
  const moved = [];
  for (const s of stores.filter((x) => work.leftover.includes(x.slug))) {
    moveInto(s.profilesDir, path.join(s.dir, "backup", leftoverBackup(s)), "profiles");
    moved.push(s.slug);
  }
  for (const s of legacy) {
    stage("switch", { repo: s.slug });
    unchanged(s);
    const dir = path.join(s.dir, "backup", stamp);
    moveInto(s.activeFile, dir);
    if (fs.existsSync(s.profilesDir)) moveInto(s.profilesDir, dir);
    s.event("layout.switch", { backup: dir, by });
    switched.push(s.slug);
  }
  clearResolvedConfig();

  // 6. preferences.json, after the last repository. The new layout does not read it.
  let preferences = false;
  if (fs.existsSync(preferencesPath(env)) && stores.every((s) => s.layout() === "machine")) {
    stage("preferences");
    moveInto(preferencesPath(env), homeBackup);
    preferences = true;
  }

  // 9. The rename in the working tree of the current checkout, after every switch: a linked worktree reads the working-tree
  // file, so removing keys first would take them from a repository that still reads the old layout.
  stage("rename");
  const renamed = renameCheckout(store, plan.checkout);
  clearResolvedConfig();
  return { status: "applied", plan, backup: { home: homeBackup, stamp }, written, switched, moved, preferences, renamed };
}

// The text of a run, and of a refused run (every conflict and error).
export function formatApplied(r) {
  const c = r.plan.checkout;
  const out = [];
  if (r.written.length) out.push(`layout: wrote ${r.written.join(", ")}`);
  for (const slug of r.switched) out.push(`layout: ${slug}: switched to the new layout`);
  for (const slug of r.moved) out.push(`layout: ${slug}: moved the old profiles folder left by an earlier run`);
  if (r.preferences) out.push("layout: moved preferences.json");
  if (r.switched.length || r.moved.length || r.preferences || r.written.length) out.push(`layout: the old files are in ${r.backup.home} and in backup/${r.backup.stamp}/ of each repository folder`);
  if (r.renamed) out.push(`${c.repo}: renamed ${r.renamed.from} to ${r.renamed.to} in the working tree${r.renamed.removed.length ? `, removed ${r.renamed.removed.join(", ")} (now in settings.yml or the profiles)` : ""}. Nothing is committed: commit it by PR.`);
  if (c.staleBranches.length) out.push(`open PRs with the old path: ${c.staleBranches.join(", ")}`);
  out.push("rollout order:", ...c.rollout.map((x, i) => `  ${i + 1}. ${x}`));
  return out.join("\n");
}
export function formatRefused(plan) {
  const show = (v) => JSON.stringify(v);
  return [
    "layout: nothing was written",
    ...plan.conflicts.flatMap((x) => [`conflict ${x.kind} ${x.key ?? x.name}`, ...x.values.map((v) => `  ${show(v.value)}  <- ${v.sources.join(", ")}`), ...(x.proposals ? [`  rename: ${x.proposals.join(", ")}`] : [])]),
    ...plan.errors.map((e) => `error: ${e}`),
    "Answer each conflict with --pick, --per-repo, --rename or --default, fix each error, then run again (a dry run prints the plan).",
  ].join("\n");
}

