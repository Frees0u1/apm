// apm-flow migrate, the state rename: the state `PendingPick` is `Ready` now, with no compatibility. One run per
// repository, a dry run unless applied, idempotent. It changes, in this order:
//   1. GitHub: the label `Ready` (the color and description of the old label), then each open issue and PR that carries
//      the old label (add `Ready`, remove the old one). The old label stays in the repository for closed items.
//   2. The live engine state: runs that are live or not yet routed, implementer bindings, open decisions, open signals,
//      and the queue, works, stalls, snapshot, drops and merge-queue documents. Finished runs, answered decisions,
//      acknowledged signals and the event log are history and stay as written.
//   3. Config: every local profile (a backup is kept), `.github/apm.example.yml` and a legacy `.github/apm.yml` of this checkout.
//   4. The state directory is upgraded to the current version, last (the steps of older versions run too). A failure earlier
//      leaves the old version and the engine refusing; a second run completes.
// --apply needs a dispatch-wide pause and the engine lease, so no tick writes next to it.
// This file and shared/state-rename.mjs are the only code that knows the old name.
import fs from "node:fs";
import path from "node:path";
import { NEW_STATE, OLD_STATE, renameInText, renameInValue } from "../../../shared/state-rename.mjs";
import { acquireLease, releaseLease } from "../engine/lease.mjs";
import { editBinding, readBinding } from "../engine/implementers.mjs";
import { indexed } from "../engine/state/common.mjs";
import { STATE_VERSION, hasStateRecords, readStateVersion, stateDirExists } from "../engine/state/version.mjs";
import { upgradeState } from "../engine/upgrade.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { stateOf } from "../engine/state/index.mjs";
import { readJson, writeJson } from "../state.mjs";
import { atomicWrite } from "./store.mjs";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SINGLE_DOCS = ["queue.json", "works.json", "stalls.json", "snapshot.json", "drops.json", "merge-queue.json"];
const list = (d) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};
const isOld = (n) => typeof n === "string" && n.toLowerCase() === OLD_STATE.toLowerCase();

// The live state documents that name the old state: [{ file, value, count }].
export function stateTargets(dir) {
  const out = [];
  const add = (file, keep) => {
    const doc = readJson(file, null);
    if (doc === null || (keep && !keep(doc))) return;
    const { value, count } = renameInValue(doc);
    if (count) out.push({ file, value, count });
  };
  for (const f of SINGLE_DOCS) add(path.join(dir, f));
  for (const f of list(path.join(dir, "implementers")).filter((n) => n.endsWith(".json"))) add(path.join(dir, "implementers", f));
  for (const f of list(path.join(dir, "decisions")).filter((n) => n.endsWith(".json"))) add(path.join(dir, "decisions", f), (d) => d.status === "open");
  for (const f of list(path.join(dir, "signals")).filter((n) => n.endsWith(".json"))) add(path.join(dir, "signals", f), (s) => !s.ack);
  const runs = path.join(dir, "runs");
  const live = (r) => r && typeof r === "object" && r.run && indexed(r);
  for (const f of list(runs).filter((n) => n.endsWith(".json") && n !== "active.json")) add(path.join(runs, f), live);
  for (const d of list(runs).filter((n) => DAY.test(n))) for (const f of list(path.join(runs, d)).filter((n) => n.endsWith(".json"))) add(path.join(runs, d, f), live);
  return out;
}

// The config files of this checkout and the local profiles that name the old state: [{ file, kind, text, count }].
export function configTargets(store) {
  const out = [];
  const add = (file, kind) => {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      return;
    }
    const r = renameInText(text);
    if (r.count) out.push({ file, kind, text: r.text, original: text, count: r.count });
  };
  for (const n of store.localProfiles()) add(store.profileFile(n), "profile");
  add(path.join(store.root, ".github", "apm.example.yml"), "example");
  add(path.join(store.root, ".github", "apm.yml"), "legacy");
  return out;
}

// The open PRs whose branch still has the old example file: after the deployment each such worktree fails the config check.
function staleBranches(gh) {
  const out = [];
  for (const p of gh.openPrs?.() ?? []) {
    if (p.isCrossRepository) continue;
    try {
      const file = gh.json("api", `repos/{owner}/{repo}/contents/.github/apm.example.yml?ref=${encodeURIComponent(p.headRefName)}`);
      if (renameInText(Buffer.from(file?.content ?? "", "base64").toString("utf8")).count) out.push(`#${p.number} (${p.headRefName})`);
    } catch (e) {
      ignore("a branch without the example file has nothing to merge", e);
    }
  }
  return out;
}

// The bindings that wait for the engine's key of the new updated_at (see applyReady): [issue].
const marker = (n) => `migrate:ready:${n}`;
const pendingMarkers = (st) => st.bindings.list().filter((b) => (b.seen || []).includes(marker(b.issue))).map((b) => b.issue);

// What the state directory needs: the recorded version when it is below the current one (0 for records with no state.json).
function versionToUpgrade(dir) {
  const v = readStateVersion(dir);
  if (v === null) return hasStateRecords(dir) ? 0 : null;
  return v < STATE_VERSION ? v : null;
}

// What the migration would change for one repository. `gh` is null for a repository without a GitHub origin.
export function planReady({ store, stateDir, gh }) {
  const notes = [];
  const plan = { repo: store.slug, label: null, items: [], markers: [], state: [], config: [], version: null, notes, blockers: [] };
  if (gh) {
    const labels = gh.list("repos/{owner}/{repo}/labels?per_page=100");
    const old = labels.find((l) => isOld(l.name));
    const fresh = labels.find((l) => l.name.toLowerCase() === NEW_STATE.toLowerCase());
    // GitHub label names ignore case but the engine compares them exactly: another spelling must be renamed first.
    if (fresh && fresh.name !== NEW_STATE) plan.blockers.push(`the label "${fresh.name}" exists: rename it to exactly "${NEW_STATE}" on GitHub (the engine compares label names exactly), then run again`);
    if (old) {
      plan.label = fresh ? null : { color: old.color, description: old.description ?? "" };
      plan.items = gh.list(`repos/{owner}/{repo}/issues?state=open&labels=${encodeURIComponent(old.name)}&per_page=100`).map((i) => ({ number: i.number, pr: Boolean(i.pull_request), updated_at: i.updated_at ?? "" }));
    } else if (!fresh) notes.push(`the repository has neither the label ${OLD_STATE} nor ${NEW_STATE}: labels sync creates ${NEW_STATE} from the config`);
    const stale = staleBranches(gh);
    if (stale.length) notes.push(`open PRs whose branch still has the old .github/apm.example.yml (merge the default branch into each after the config change lands): ${stale.join(", ")}`);
  } else notes.push("no GitHub origin: the label and the open items are not migrated");
  if (stateDirExists(stateDir)) {
    plan.state = stateTargets(stateDir);
    plan.version = versionToUpgrade(stateDir);
    plan.markers = pendingMarkers(stateOf(stateDir));
  }
  plan.config = configTargets(store);
  if (plan.config.some((c) => c.kind === "example")) notes.push(".github/apm.example.yml is rewritten in this checkout only: merge that change into the default branch (the engine reads the config there), and merge the default branch into open branches");
  notes.push("the old label stays in the repository for closed issues and PRs; do not run labels sync --prune");
  return plan;
}

export const readyIsEmpty = (p) => !p.label && !p.items.length && !p.markers.length && !p.state.length && !p.config.length && p.version === null;

export function formatReady(plan, { applied = false } = {}) {
  const lines = [];
  const v = applied ? "" : "would ";
  const p = (s) => lines.push(`${plan.repo}: ${v}${s}`);
  if (plan.label) p(`create the label ${NEW_STATE} (color ${plan.label.color}, the description of the old label)`);
  for (const i of plan.items) p(`move ${i.pr ? "PR" : "issue"} #${i.number} from ${OLD_STATE} to ${NEW_STATE}`);
  for (const n of plan.markers) p(`record the engine's key for the moved issue #${n}`);
  for (const s of plan.state) p(`rewrite ${s.count} mention(s) in state ${path.relative(path.dirname(path.dirname(s.file)), s.file)}`);
  for (const c of plan.config) p(`rewrite ${c.count} mention(s) in ${c.kind} ${c.kind === "profile" ? path.basename(c.file) : path.relative(path.dirname(path.dirname(c.file)), c.file)}${c.kind === "profile" ? " (a backup is kept)" : ""}`);
  if (plan.version !== null) p(`upgrade the state directory to version ${STATE_VERSION} (now ${plan.version})`);
  if (readyIsEmpty(plan)) lines.push(`${plan.repo}: nothing to migrate for the state rename`);
  for (const n of plan.notes) lines.push(`${plan.repo}: note: ${n}`);
  for (const b of plan.blockers) lines.push(`${plan.repo}: blocked: ${b}`);
  return lines.join("\n");
}

// Throws when the guards fail; else writes in the order above and returns what it did.
export function applyReady(plan, { store, stateDir, gh, by, now = () => Date.now() }) {
  if (readyIsEmpty(plan)) return { label: false, items: 0, state: 0, config: 0, version: null };
  const pause = store.runtime({ kind: "pause" }).find((e) => !e.provider);
  if (!pause) throw new Error(`${plan.repo}: not migrated. Pause dispatch first (apm-flow pause in this repository), so no new work starts during the migration; resume after it`);
  let lease = null;
  if (stateDirExists(stateDir)) {
    const got = acquireLease(stateDir, { unmigrated: true });
    if (!got.ok) throw new Error(`${plan.repo}: not migrated. The engine lease is held by ${got.holder?.host}:${got.holder?.pid} since ${got.holder?.at}; wait for that tick to end and run again`);
    lease = got.lease;
  }
  const done = { label: false, items: 0, state: 0, config: 0, version: null };
  try {
    const st = stateDirExists(stateDir) ? stateOf(stateDir) : null;
    if (gh) {
      if (plan.label) {
        gh.gh("api", "-X", "POST", "repos/{owner}/{repo}/labels", "-f", `name=${NEW_STATE}`, "-f", `color=${plan.label.color}`, "-f", `description=${plan.label.description}`);
        done.label = true;
      }
      // The label change moves updated_at, and the engine posts "Ready again" to a bound implementer for each new time.
      // A binding that had handled the move before (a turn in progress, or the key of the old time seen) gets a marker
      // first; once every label is moved the marker becomes the key of the new time. The marker lives in the binding,
      // so a run that stops in between finishes the job. A binding that had not handled the state keeps no marker:
      // the engine posts its turn, as it would have before.
      if (st) {
        for (const i of plan.items.filter((x) => !x.pr)) {
          const b = readBinding(st, i.number);
          const old = `ready:${i.number}@${i.updated_at}`;
          if (b && (b.turn || (b.seen || []).includes(old) || b.inbox.some((e) => e.key === old))) editBinding(st, i.number, (x) => ({ ...x, seen: [...new Set([...(x.seen || []), marker(i.number)])] }), now());
        }
      }
      for (const i of plan.items) {
        gh.setState(i.number, [OLD_STATE], NEW_STATE);
        done.items += 1;
      }
      if (st) {
        for (const n of pendingMarkers(st)) {
          const at = gh.json("api", `repos/{owner}/{repo}/issues/${n}`)?.updated_at ?? "";
          editBinding(st, n, (x) => ({ ...x, seen: [...new Set([...(x.seen || []).filter((k) => k !== marker(n)), `ready:${n}@${at}`])] }), now());
        }
      }
    }
    // The targets are listed again under the lease: a record may have appeared since the plan was made.
    for (const s of stateDirExists(stateDir) ? stateTargets(stateDir) : []) {
      const doc = readJson(s.file, null);
      if (doc === null) continue;
      const r = renameInValue(doc);
      if (r.count) {
        writeJson(s.file, r.value);
        done.state += 1;
      }
    }
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
    for (const c of plan.config) {
      const text = fs.readFileSync(c.file, "utf8");
      const r = renameInText(text);
      if (!r.count) continue;
      if (c.kind === "profile") atomicWrite(path.join(store.dir, "backup", `${path.basename(c.file, ".yml")}.yml.${stamp}`), text);
      atomicWrite(c.file, r.text);
      done.config += 1;
    }
    // Last: the version. upgradeState runs the steps of the older versions too (a state from before version 3 has not had them).
    if (stateDirExists(stateDir) && versionToUpgrade(stateDir) !== null) {
      upgradeState(stateDir, { now: now(), migrated: true });
      done.version = STATE_VERSION;
    }
    store.event?.("migrate.ready", { by, repo: plan.repo, items: done.items, state: done.state, config: done.config });
  } finally {
    if (lease) releaseLease(stateDir, lease);
  }
  return done;
}
