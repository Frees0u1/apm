// apm-flow migrate (04 4.7): proposes moving today's personal .github/apm.yml into a local profile, and today's
// hand-made state files into runtime entries. Dry run by default. With apply it writes a backup, the profile, makes it
// active and records the runtime entries; it is safe to run twice and never deletes or edits the old files.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { misplacedKeys } from "../../../shared/config-schema.mjs";
import { atomicWrite, parseYamlFile } from "./store.mjs";
import { CONFIG_PATH, EXAMPLE_PATH, legacyPersonalFile, resolveConfig } from "./resolve.mjs";
import { validateConfig } from "../config.mjs";
import { proposePipeline } from "./postmerge.mjs";

// The errors the config would have once the profile is active: the repository config and the profile, checked as
// loadConfig checks them. A repository from before the split keeps its facts (maintainers, labels, ...) only in
// .github/apm.yml, so a profile without them would break every command.
function effectiveErrors(store, name, raw) {
  const pending = store.pending;
  store.pending = { name, raw };
  try {
    const r = resolveConfig(store, { includeKit: false, profile: name, runtime: false });
    return [...r.errors, ...validateConfig(r.config).errors];
  } catch (e) {
    return [e.message];
  } finally {
    store.pending = pending;
  }
}

// Returns { legacy, profile: {name, text, keys, exists, same}, facts: [keys], runtime: [entries], pipeline, notes,
// blockers }. blockers are the reasons --apply refuses.
export function planMigration(store, { name = "default", primary = null, stateDir = null, postMergeBrief = null } = {}) {
  const notes = [];
  const blockers = [];
  const legacy = legacyPersonalFile(store.root, primary);
  let profile = null;
  let facts = [];
  if (legacy) {
    const raw = parseYamlFile(legacy, CONFIG_PATH);
    facts = misplacedKeys(raw, ["policy"]);
    const doc = YAML.parseDocument(fs.readFileSync(legacy, "utf8"));
    for (const k of facts) doc.deleteIn(k.split("."));
    doc.commentBefore = ` Local profile "${name}", migrated by apm-flow migrate from ${CONFIG_PATH} on ${new Date(store.now()).toISOString().slice(0, 10)}.\n Run policy only; repository facts belong in .github/apm.example.yml.${doc.commentBefore ? `\n${doc.commentBefore}` : ""}`;
    const text = String(doc);
    const exists = store.hasProfile(name);
    const same = exists && YAML.stringify(YAML.parse(fs.readFileSync(store.profileFile(name), "utf8")) ?? {}) === YAML.stringify(YAML.parse(text) ?? {});
    profile = { name, text, keys: Object.keys(YAML.parse(text) ?? {}), exists, same };
    const errors = effectiveErrors(store, name, YAML.parse(text) ?? {});
    if (errors.length) {
      const hasExample = fs.existsSync(path.join(store.root, EXAMPLE_PATH));
      blockers.push(
        `with profile ${name} active the config would be invalid:\n  - ${errors.join("\n  - ")}\n  ${hasExample ? `move the repository facts it needs (${facts.join(", ") || "see above"}) into ${EXAMPLE_PATH} by PR first` : `there is no ${EXAMPLE_PATH}: move the repository facts (${facts.join(", ") || "see above"}) from ${CONFIG_PATH} into a committed ${EXAMPLE_PATH} by PR first`}, then run apm-flow migrate again`,
      );
    }
    if (facts.length) notes.push(`repository facts in ${CONFIG_PATH} (${facts.join(", ")}): move them into .github/apm.example.yml by PR if they should hold for everyone; the profile leaves them out`);
  } else notes.push(`no ${CONFIG_PATH}: nothing to move into a profile`);

  const runtime = [];
  if (stateDir && fs.existsSync(stateDir)) {
    const existing = store.runtime();
    const pausedFile = path.join(stateDir, "PAUSED_DISPATCH");
    if (fs.existsSync(pausedFile) && !existing.some((e) => e.kind === "pause" && !e.provider)) {
      const why = fs.readFileSync(pausedFile, "utf8").trim().split("\n")[0] || "PAUSED_DISPATCH";
      runtime.push({ kind: "pause", reason: `migrated from PAUSED_DISPATCH: ${why}`.slice(0, 300) });
    }
    const deferredFile = path.join(stateDir, "deferred.txt");
    if (fs.existsSync(deferredFile))
      for (const line of fs.readFileSync(deferredFile, "utf8").split("\n")) {
        const m = /^\s*(\d+)\s*(?:#\s*(.*))?$/.exec(line);
        if (!m) continue;
        const issue = Number(m[1]);
        if (existing.some((e) => e.kind === "defer" && e.issue === issue) || runtime.some((e) => e.issue === issue)) continue;
        runtime.push({ kind: "defer", issue, reason: m[2]?.trim() || "migrated from deferred.txt" });
      }
    const kept = ["PAUSED", "holds", "acks", "dispatch.json"].filter((f) => fs.existsSync(path.join(stateDir, f)));
    const overrides = fs.readdirSync(stateDir).filter((f) => /^override.*\.json$/.test(f));
    if (kept.length || overrides.length) notes.push(`kept as they are, still read by the current commands: ${[...kept, ...overrides].join(", ")}`);
    if (runtime.length) notes.push("PAUSED_DISPATCH and deferred.txt stay in place too: the runtime entries are copies, and both are read until the engine replaces them");
  }

  let pipeline = null;
  if (postMergeBrief && fs.existsSync(postMergeBrief)) {
    pipeline = proposePipeline(fs.readFileSync(postMergeBrief, "utf8"));
    if (pipeline) notes.push(`a post-merge pipeline proposed from the commands in ${path.basename(postMergeBrief)}: confirm it, then add it under postMerge.pipelines in .github/apm.example.yml by PR (the file stays the deployer brief)`);
  }
  return { legacy, profile, facts, runtime, pipeline, notes, blockers };
}

export function formatMigration(plan, { applied = false } = {}) {
  const lines = [];
  if (plan.profile) {
    const p = plan.profile;
    const verb = applied ? "wrote" : "would write";
    lines.push(p.same ? `profile ${p.name}: already migrated (same content)` : p.exists ? `profile ${p.name}: exists with other content; ${applied ? "replaced (--force)" : "not replaced without --force"}` : `${verb} local profile ${p.name} from ${CONFIG_PATH} (keys: ${p.keys.join(", ") || "none"}) and make it active`);
  }
  for (const e of plan.runtime) lines.push(`${applied ? "recorded" : "would record"} runtime ${e.kind}${e.issue ? ` #${e.issue}` : ""}: ${e.reason}`);
  if (plan.pipeline) lines.push(`proposed post-merge pipeline:\n${YAML.stringify({ postMerge: { pipelines: [plan.pipeline] } }).replace(/^/gm, "  ")}`);
  for (const n of plan.notes) lines.push(`note: ${n}`);
  for (const b of plan.blockers || []) lines.push(`blocked: ${b}`);
  if (!applied && plan.blockers?.length) lines.push("Dry run: nothing written. --apply refuses until the blocks above are resolved.");
  else if (!applied) lines.push("Dry run: nothing written. Run apm-flow migrate --apply to do it; the old files are never deleted.");
  return lines.join("\n");
}

// Applies a plan. Throws when the profile exists with other content and force is not set.
export function applyMigration(store, plan, { by, force = false } = {}) {
  if (plan.blockers?.length) throw new Error(`not migrated, nothing written:\n- ${plan.blockers.join("\n- ")}`);
  const done = { backup: null, profile: null, active: null, runtime: [] };
  if (plan.profile && !plan.profile.same) {
    if (plan.profile.exists && !force) throw new Error(`profile ${plan.profile.name} exists with other content; rerun with --force to replace it (a backup is kept)`);
    const stamp = new Date(store.now()).toISOString().replace(/[:.]/g, "-");
    const backup = path.join(store.dir, "backup", `apm.yml.${stamp}`);
    atomicWrite(backup, fs.readFileSync(plan.legacy, "utf8"));
    if (plan.profile.exists) atomicWrite(path.join(store.dir, "backup", `${plan.profile.name}.yml.${stamp}`), fs.readFileSync(store.profileFile(plan.profile.name), "utf8"));
    done.backup = backup;
    done.profile = store.writeProfileText(plan.profile.name, plan.profile.text, { by, replace: plan.profile.exists, event: "migrate.profile" });
  }
  if (plan.profile && store.active() !== plan.profile.name) done.active = store.use(plan.profile.name, by).to;
  for (const e of plan.runtime) done.runtime.push(store.addRuntime({ ...e, by }));
  store.event("migrate", { by, profile: plan.profile?.name ?? null, runtime: done.runtime.length });
  return done;
}
