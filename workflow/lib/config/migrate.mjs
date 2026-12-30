// apm-flow migrate: the one-time import of a v1 setup into v2. Dry run by default. With apply it writes a
// backup, the local profile (made active), the runtime entries and the run records; it is safe to run twice and never
// deletes or edits the old files, which nothing reads afterwards.
//   .github/apm.yml                     -> local profile `default` (run policy only), made active; without the file,
//                                          an empty profile, so the machine has an active profile either way. Retired
//                                          keys are dropped with a note: preMerge, postMerge, dispatch.timeoutMinutes,
//                                          dispatch.cooldownMinutes and `dispatch` in schedule.jobs
//   PAUSED_DISPATCH, PAUSED             -> pause entries (PAUSED only while its reset time is ahead)
//   dispatch.json provider cooldowns    -> provider pause entries until the cooldown ends
//   deferred.txt                        -> defer entries
//   holds/                              -> hold entries (issue and PR numbers share one sequence on GitHub)
//   override*.json (quota resume)       -> override entries turning the quota guard off until they end
//   agents.md and previous/*/agents.md  -> run records in state lost, one per open running line
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { misplacedKeys } from "../../../shared/config-schema.mjs";
import { atomicWrite } from "../atomic-write.mjs";
import { parseYamlFile } from "./store.mjs";
import { moveCapacityKey } from "./migrate-capacity.mjs";
import { REPO_CONFIG_PATH } from "../../../shared/repo-config.mjs";
import { CONFIG_PATH, legacyPersonalFile, resolveConfig } from "./resolve.mjs";
import { validateConfig } from "../config.mjs";
import { createRun, newRun, readRun, RUN_ROLES } from "../engine/runs.mjs";
import { unitName } from "../schedule.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { firstLine } from "../../../shared/helpers.mjs";

// The errors the config would have once the profile is active: the repository config and the profile, checked as
// loadConfig checks them. A repository from before the split keeps its facts (maintainers, labels, ...) only in
// .github/apm.yml, so a profile without them would break every command.
function effectiveErrors(store, name, raw) {
  const pending = store.pending;
  store.pending = { name, raw };
  try {
    const r = resolveConfig(store, { includeKit: false, local: true, profile: name, runtime: false });
    return [...r.errors, ...validateConfig(r.config).errors];
  } catch (e) {
    return [e.message];
  } finally {
    store.pending = pending;
  }
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};
const readJsonFile = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};
const iso = (ms) => new Date(ms).toISOString();
const PROVIDER_KEY = /^[a-z][a-z0-9-]*$/;

// The runtime entries the v1 state files stand for, without those the runtime layer already has. Returns { entries,
// notes }.
export function runtimeFromState(legacyDir, existing, now) {
  const entries = [];
  const notes = [];
  const has = (pred) => existing.some(pred) || entries.some(pred);
  const paused = readText(path.join(legacyDir, "PAUSED_DISPATCH"));
  if (paused !== null && !has((e) => e.kind === "pause" && !e.provider)) entries.push({ kind: "pause", reason: `migrated from PAUSED_DISPATCH: ${firstLine(paused) || "set by hand"}`.slice(0, 300) });
  const quotaPause = readText(path.join(legacyDir, "PAUSED"));
  if (quotaPause !== null) {
    // The quota guard writes "<written at> <why>", the why naming each provider's reset time; it cleared itself once a
    // provider recovered, so it becomes a pause only until the latest reset time still ahead.
    const times = [...quotaPause.matchAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z/g)].slice(1).map((m) => Date.parse(m[0])).filter((t) => t > now);
    if (times.length && !has((e) => e.kind === "pause" && !e.provider)) entries.push({ kind: "pause", until: iso(Math.max(...times)), reason: `migrated from PAUSED (quota): ${quotaPause.trim().replace(/^\S+\s+/, "")}`.slice(0, 300) });
    else if (!times.length) notes.push("PAUSED names no reset time ahead: not imported (the quota pause is over)");
  }
  const dispatchState = readJsonFile(path.join(legacyDir, "dispatch.json"));
  for (const [target, cd] of Object.entries(dispatchState?.providerCooldowns || {})) {
    const until = Number(cd?.until);
    if (!(until > now) || has((e) => e.kind === "pause" && e.provider === target)) continue;
    entries.push({ kind: "pause", provider: target, until: iso(until), reason: `migrated cooldown: ${cd?.reason || "usage limit reached"}`.slice(0, 300) });
  }
  const deferred = readText(path.join(legacyDir, "deferred.txt"));
  for (const line of (deferred ?? "").split("\n")) {
    const m = /^\s*#?(\d+)\s*(?:#\s*(.*))?$/.exec(line);
    if (!m) continue;
    const issue = Number(m[1]);
    if (!has((e) => e.kind === "defer" && e.issue === issue)) entries.push({ kind: "defer", issue, reason: m[2]?.trim() || "migrated from deferred.txt" });
  }
  let holdFiles = [];
  try {
    holdFiles = fs.readdirSync(path.join(legacyDir, "holds")).filter((f) => !f.endsWith(".tmp")).sort();
  } catch (e) {
    ignore("no holds directory: no holds to migrate", e);
  }
  for (const f of holdFiles) {
    const h = readJsonFile(path.join(legacyDir, "holds", f));
    const n = Number(/^#?(\d+):/.exec(String(h?.key ?? ""))?.[1]);
    if (!n) {
      if (h?.key) notes.push(`hold ${h.key}: names no issue or PR; not imported`);
      continue;
    }
    if (h.until && !(Date.parse(h.until) > now)) continue;
    if (has((e) => e.kind === "hold" && (e.issue === n || e.pr === n))) continue;
    entries.push({ kind: "hold", issue: n, ...(h.until ? { until: h.until } : {}), reason: `migrated hold ${h.key}: ${h.reason || "no reason"}`.slice(0, 300) });
  }
  let files = [];
  try {
    files = fs.readdirSync(legacyDir).filter((f) => /^override(-.+)?\.json$/.test(f)).sort();
  } catch (e) {
    ignore("no state directory: no overrides to migrate", e);
  }
  for (const f of files) {
    const until = Number(readJsonFile(path.join(legacyDir, f))?.until);
    if (!(until > now)) continue;
    const provider = /^override-(.+)\.json$/.exec(f)?.[1] ?? null;
    if (provider && !PROVIDER_KEY.test(provider)) {
      notes.push(`${f}: not a provider name the config knows; not imported`);
      continue;
    }
    const key = provider ? `quota.providers.${provider}.enabled` : "quota.enabled";
    if (!has((e) => e.kind === "override" && e.key === key)) entries.push({ kind: "override", key, value: false, until: iso(until), reason: `migrated from ${f} (quota resume)` });
  }
  return { entries, notes };
}

const LINE = /^(PR #|#)(\d+) (\S+) (\S+) -> (\S+) · since (\S+)/;
const RUN_ID = /^[\w.:-]{1,64}$/;

// One run record in state lost per running line of agents.md and previous/*/agents.md, newest line per target and
// role. A line that already has a run record (its run id, or an earlier migration) is skipped.
export function lostRunsFromLedger(legacyDir, { repo = null, now = Date.now() } = {}) {
  const files = [path.join(legacyDir, "agents.md")];
  try {
    for (const d of fs.readdirSync(path.join(legacyDir, "previous"))) files.push(path.join(legacyDir, "previous", d, "agents.md"));
  } catch (e) {
    ignore("no previous directory: only the current agents.md is read", e);
  }
  const byKey = new Map();
  for (const file of files) {
    for (const line of (readText(file) ?? "").split("\n")) {
      const m = LINE.exec(line);
      if (!m || m[4] !== "running" || !RUN_ROLES.includes(m[3])) continue;
      const l = { pr: m[1] === "PR #", number: Number(m[2]), role: m[3], since: m[6], id: / · id:(\S+)/.exec(line)?.[1] ?? null, provider: / · provider:(\S+)/.exec(line)?.[1] ?? null, run: / · run:(\S+)/.exec(line)?.[1] ?? null };
      const key = `${l.pr ? "pr" : "issue"}-${l.number}-${l.role}`;
      if (!byKey.has(key) || String(byKey.get(key).since) < String(l.since)) byKey.set(key, l);
    }
  }
  const out = [];
  for (const l of byKey.values()) {
    const run = l.run && RUN_ID.test(l.run) ? l.run : `v1.${l.pr ? "pr" : "issue"}${l.number}.${l.role}.${String(l.since).replace(/\D/g, "").slice(0, 14)}`;
    if (readRun(legacyDir, run)) continue;
    const record = newRun({ run, repo, issue: l.pr ? null : l.number, pr: l.pr ? l.number : null, role: l.role, provider: l.provider, startedBy: { kind: "v1" }, backend: l.id ? { kind: "v1", agentId: l.id } : null }, now);
    record.state = "lost";
    record.note = `imported by apm-flow migrate: running in agents.md since ${l.since}`;
    record.times.started = Number.isNaN(Date.parse(l.since)) ? null : l.since;
    record.times.ended = iso(now);
    out.push(record);
  }
  return out;
}

// Returns { legacy, profile: {name, text, keys, exists, same}, facts: [keys], runtime: [entries], runs: [records],
// notes, blockers }. blockers are the reasons --apply refuses.
// v1 keys with no v2 meaning.
export const RETIRED_KEYS = ["preMerge", "postMerge"];
// v1 dispatch loop settings with no v2 meaning: the engine starts every worker, so there is no dispatch timer, timeout
// or cooldown (quota pauses replace the cooldown).
export const RETIRED_DISPATCH_KEYS = ["timeoutMinutes", "cooldownMinutes"];

export function planMigration(store, { name = "default", primary = null, stateDir = null } = {}) {
  const notes = [];
  const blockers = [];
  const legacy = legacyPersonalFile(store.root, primary);
  const now = store.now();
  let facts = [];
  let text;
  if (legacy) {
    const raw = parseYamlFile(legacy, CONFIG_PATH);
    facts = misplacedKeys(raw, ["policy"]);
    const doc = YAML.parseDocument(fs.readFileSync(legacy, "utf8"));
    for (const k of facts) doc.deleteIn(k.split("."));
    // The v1 landing hooks are retired (the engine's merge only merges and cleans up): never carried into a profile.
    const retired = RETIRED_KEYS.filter((k) => Object.hasOwn(raw, k));
    for (const k of retired) doc.delete(k);
    if (retired.length) notes.push(`${retired.join(", ")} dropped: the merge only merges and cleans up (workflow/spec/merge.md); a post-merge file stays as your own checklist`);
    // The scheduled v1 dispatcher is retired: the engine runs the loop.
    const dropped = RETIRED_DISPATCH_KEYS.filter((k) => raw.dispatch && typeof raw.dispatch === "object" && Object.hasOwn(raw.dispatch, k)).map((k) => `dispatch.${k}`);
    for (const k of dropped) doc.deleteIn(k.split("."));
    try {
      if (moveCapacityKey(doc)) notes.push("dispatch.maxImplementers moved to dispatch.capacity.implementer");
    } catch (e) {
      blockers.push(`${CONFIG_PATH}: ${e.message}; edit it by hand (move dispatch.maxImplementers to dispatch.capacity.implementer), then run apm-flow migrate again`);
    }
    const jobs = raw.schedule?.jobs;
    if (Array.isArray(jobs) && jobs.includes("dispatch")) {
      doc.setIn(["schedule", "jobs"], jobs.filter((j) => j !== "dispatch"));
      dropped.push("dispatch in schedule.jobs");
    }
    const unit = unitName(store.slug || "owner/repo", "dispatch");
    if (dropped.length) notes.push(`${dropped.join(", ")} dropped: the APM engine starts every worker, so there is no scheduled dispatcher, timeout or cooldown. If you installed the v1 dispatch unit with apm-flow schedule, it keeps calling the removed command; remove it by hand (macOS: launchctl bootout gui/$(id -u)/${unit}; rm ~/Library/LaunchAgents/${unit}.plist. Linux: systemctl --user disable --now ${unit}.timer; rm ~/.config/systemd/user/${unit}.{service,timer})`);
    doc.commentBefore = ` Local profile "${name}", migrated by apm-flow migrate from ${CONFIG_PATH} on ${iso(now).slice(0, 10)}.\n Run policy only; repository facts belong in ${REPO_CONFIG_PATH}.${doc.commentBefore ? `\n${doc.commentBefore}` : ""}`;
    text = String(doc);
    if (facts.length) notes.push(`repository facts in ${CONFIG_PATH} (${facts.join(", ")}): move them into ${REPO_CONFIG_PATH} by PR if they should hold for everyone; the profile leaves them out`);
  } else {
    text = `# Local profile ${name}: run policy for this repository on this machine (workflow/spec/config.md).\n{}\n`;
    notes.push(`no ${CONFIG_PATH}: the profile starts empty (the repository config's values apply)`);
  }
  const parsed = YAML.parse(text) ?? {};
  const exists = store.hasProfile(name);
  // An existing profile is kept as it is when there is nothing to import into it.
  const same = exists && (!legacy || YAML.stringify(YAML.parse(fs.readFileSync(store.profileFile(name), "utf8")) ?? {}) === YAML.stringify(parsed));
  const profile = { name, text, keys: Object.keys(parsed), exists, same };
  const errors = same ? [] : effectiveErrors(store, name, parsed);
  if (errors.length) {
    const hasExample = fs.existsSync(path.join(store.root, REPO_CONFIG_PATH));
    blockers.push(
      `with profile ${name} active the config would be invalid:\n  - ${errors.join("\n  - ")}\n  ${hasExample ? (facts.length ? `move the repository facts it needs (${facts.join(", ")}) into ${REPO_CONFIG_PATH} by PR first, or fix the values above in ${CONFIG_PATH}` : `fix the values above in ${legacy ? CONFIG_PATH : "the profile"}`) : `there is no ${REPO_CONFIG_PATH}: move the repository facts (${facts.join(", ") || "see above"})${legacy ? ` from ${CONFIG_PATH}` : ""} into a committed ${REPO_CONFIG_PATH} by PR first (apm-flow init writes one)`}, then run apm-flow migrate again`,
    );
  }

  let runtime = [];
  let runs = [];
  if (stateDir) {
    let existing = [];
    try {
      existing = store.runtime({ includeExpired: true });
    } catch (e) {
      blockers.push(e.message);
    }
    const r = runtimeFromState(stateDir, existing, now);
    runtime = r.entries;
    notes.push(...r.notes);
    runs = lostRunsFromLedger(stateDir, { repo: store.slug, now });
    if (runtime.length || runs.length) notes.push("the old state files stay in place; nothing reads them after the import");
  }
  return { legacy, profile, facts, runtime, runs, notes, blockers };
}

export function formatMigration(plan, { applied = false } = {}) {
  const lines = [];
  const p = plan.profile;
  if (p) {
    const verb = applied ? "wrote" : "would write";
    const what = plan.legacy ? `from ${CONFIG_PATH} (keys: ${p.keys.join(", ") || "none"})` : "(empty)";
    lines.push(p.same ? `profile ${p.name}: already there${plan.legacy ? " (same content)" : ""}` : p.exists ? `profile ${p.name}: exists with other content; ${applied ? "replaced (--force)" : "not replaced without --force"}` : `${verb} local profile ${p.name} ${what} and make it active`);
  }
  for (const e of plan.runtime) lines.push(`${applied ? "recorded" : "would record"} runtime ${e.kind}${e.provider ? ` ${e.provider}` : ""}${e.issue ? ` #${e.issue}` : ""}${e.key ? ` ${e.key}=${JSON.stringify(e.value)}` : ""}${e.until ? ` until ${e.until}` : ""}: ${e.reason}`);
  for (const r of plan.runs || []) lines.push(`${applied ? "recorded" : "would record"} run ${r.run} (${r.ref.pr ? `PR #${r.ref.pr}` : `#${r.ref.issue}`} ${r.role}) as lost`);
  for (const n of plan.notes) lines.push(`note: ${n}`);
  for (const b of plan.blockers || []) lines.push(`blocked: ${b}`);
  if (!applied && plan.blockers?.length) lines.push("Dry run: nothing written. --apply refuses until the blocks above are resolved.");
  else if (!applied) lines.push("Dry run: nothing written. Run apm-flow migrate --apply to do it; the old files are never deleted.");
  return lines.join("\n");
}

// Applies a plan. Throws when the profile exists with other content and force is not set.
export function applyMigration(store, plan, { by, force = false, stateDir = null } = {}) {
  if (plan.blockers?.length) throw new Error(`not migrated, nothing written:\n- ${plan.blockers.join("\n- ")}`);
  const done = { backup: null, profile: null, active: null, runtime: [], runs: [] };
  if (plan.profile && !plan.profile.same) {
    if (plan.profile.exists && !force) throw new Error(`profile ${plan.profile.name} exists with other content; rerun with --force to replace it (a backup is kept)`);
    const stamp = iso(store.now()).replace(/[:.]/g, "-");
    if (plan.legacy) {
      done.backup = path.join(store.dir, "backup", `apm.yml.${stamp}`);
      atomicWrite(done.backup, fs.readFileSync(plan.legacy, "utf8"));
    }
    if (plan.profile.exists) atomicWrite(path.join(store.dir, "backup", `${plan.profile.name}.yml.${stamp}`), fs.readFileSync(store.profileFile(plan.profile.name), "utf8"));
    done.profile = store.writeProfileText(plan.profile.name, plan.profile.text, { by, replace: plan.profile.exists, event: "migrate.profile" });
  }
  if (plan.profile && store.active() !== plan.profile.name) done.active = store.use(plan.profile.name, by).to;
  for (const e of plan.runtime) done.runtime.push(store.addRuntime({ ...e, by }));
  if (stateDir)
    for (const r of plan.runs || []) {
      if (readRun(stateDir, r.run)) continue;
      done.runs.push(createRun(stateDir, r, store.now()).run);
    }
  store.event("migrate", { by, profile: plan.profile?.name ?? null, runtime: done.runtime.length, runs: done.runs.length });
  return done;
}
