// Orphans: what APM made on this machine and nothing claims any more (spec: workflow/spec/engine.md, "Orphans").
// `findOrphans` lists them (doctor's `orphans` check, the board's APM panel through the preflight) and `removeOrphans`
// removes them (`apm-flow cleanup --orphans`). The sources are git (worktrees, local branches), the Paseo CLI (agents,
// workspaces, projects) and two folders (the detached checkouts of runs, the request scratch directories). Everything
// runs through an injected `run(cmd, args) -> { ok, out }`, so a test never touches the daemon.
//
// An item is APM's when it is on an APM branch (`<branchPrefix><n>`, the legacy `agent-issue-<n>`), a run agent (label
// `apm.repo`), a request folder, a run checkout, or a workspace or project whose folder is inside APM's roots. It is
// claimed when an open issue or PR, a run that is not over, or a live request owns it. Anything else of the repository
// is "not APM's": listed, never removed. Items younger than the grace are skipped (a launch may be racing us).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";
import { firstLine } from "../../shared/helpers.mjs";
import { snapshotReadMaxAgeMs } from "../../shared/snapshot-age.mjs";
import { checkoutDir, checkoutsDir, holdsCheckout } from "./engine/checkouts.mjs";
import { readKept, safeToRemove } from "./engine/cleanup.mjs";
import { listRuns } from "./engine/runs.mjs";
import { fileKey } from "./engine/store.mjs";
import { readSnapshot, snapshotAge } from "./engine/snapshot.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { isInside, realPath } from "./paths.mjs";
import { issueFromBranch } from "./protocol.mjs";
import { repoSlug } from "./state.mjs";

export const ORPHAN_GRACE_MS = 10 * 60_000;
const SNAPSHOT_MAX_AGE_MS = 10 * 60_000;
const LEGACY = /^agent-issue-(\d+)$/;
export const requestsDir = (home = os.homedir()) => path.join(home, ".cache", "apm", "requests");

// A listing the CLI printed as JSON: an array, or an object holding one. null when the call or the parse failed.
function listing(run, args, keys) {
  const r = run("paseo", args);
  if (!r.ok) return null;
  try {
    const v = JSON.parse(r.out);
    if (Array.isArray(v)) return v;
    for (const k of keys) if (Array.isArray(v?.[k])) return v[k];
  } catch (e) {
    ignore("an unreadable Paseo listing is unknown, not empty", e);
  }
  return null;
}

// The real path, also for a path that is gone: its nearest existing parent is resolved (macOS /var -> /private/var).
// The Paseo CLI prints folders under the home as `~/...`.
const expand = (p) => (p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p);
const real = (p) => realPath(expand(p));
const dirOf = (o) => {
  const d = o?.workspaceDirectory ?? o?.directory ?? o?.path ?? o?.cwd ?? o?.rootPath ?? o?.root ?? null;
  return d && expand(d);
};
const busy = (a) => Boolean(a.activeTurn) || ["running", "initializing"].includes(a.status) || a.pendingPermissions > 0;
const issueOf = (prefix, branch) => (prefix ? issueFromBranch(prefix, branch) : null) ?? (LEGACY.test(branch) ? Number(LEGACY.exec(branch)[1]) : null);

// What owns things right now, read from the engine's files: { issues, branches, runs, agentIds, workspaceIds, paths }.
// A run that holds its checkout (the engine's own rule, `holdsCheckout`) claims its agent, workspace, checkout and issue; a
// run that ended less than the grace ago still claims its checkout, workspace and run, which date from before it ended.
export function readClaims(dir, snap, now = Date.now()) {
  const all = listRuns(dir);
  const live = all.filter((r) => holdsCheckout(r, now));
  // `ended` is written once, so a run that ended, ran again and ended again keeps its first end: the latest stamp counts.
  const endedAt = (r) => Math.max(...["recorded", "ended", "updated"].map((k) => Date.parse(r.times?.[k] ?? "")).filter(Number.isFinite), -Infinity);
  const recent = all.filter((r) => !live.includes(r) && now - endedAt(r) < ORPHAN_GRACE_MS);
  const claims = {
    issues: new Set([...(snap?.issues || []).map((i) => i.number), ...live.map((r) => r.ref?.issue)].filter(Boolean)),
    branches: new Set((snap?.prs || []).map((p) => p.headRefName).filter(Boolean)),
    runs: new Set([...live, ...recent].map((r) => r.run)),
    agentIds: new Set(live.map((r) => r.backend?.agentId).filter(Boolean)),
    workspaceIds: new Set([...live, ...recent].map((r) => r.backend?.workspaceId).filter(Boolean)),
    paths: new Set([...live, ...recent].map((r) => r.backend?.cwd).filter(Boolean).map(real)),
  };
  for (const r of [...live, ...recent]) claims.paths.add(real(checkoutDir(dir, r.run)));
  return claims;
}

export function isClaimed(item, c) {
  return (item.issue != null && c.issues.has(item.issue)) || (item.branch && c.branches.has(item.branch)) || (item.run && c.runs.has(item.run))
    || (item.agentId && c.agentIds.has(item.agentId)) || (item.workspaceId && c.workspaceIds.has(item.workspaceId)) || (item.path && c.paths.has(real(item.path)));
}

const sizeKb = (run, p) => {
  const r = run("du", ["-sk", p]);
  const n = r.ok ? Number(/^\d+/.exec(r.out)?.[0]) : NaN;
  return Number.isFinite(n) ? n : null;
};
const mtime = (p) => {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
};

// Why the engine's snapshot cannot say which issues are open (none, or too old: an issue opened since would look closed),
// or null when it can.
export function snapshotProblem(dir, now = Date.now()) {
  const snap = readSnapshot(dir);
  if (!snap) return "no engine snapshot to tell which issues are open; start the engine first";
  const age = snapshotAge(snap, now);
  // An idle repository's snapshot may be reused up to the limit the live engine records (snapshot-policy.mjs).
  return age > snapshotReadMaxAgeMs(stateOf(dir).health.get(), now, SNAPSHOT_MAX_AGE_MS) ? `the engine snapshot is ${Math.floor(age / 60_000)} minutes old, too old to tell which issues are open; start the engine (or its host) and try again` : null;
}

// { orphans, notApm, kept, claims, unavailable }, or null without a usable engine snapshot (see snapshotProblem).
export function findOrphans({ config, dir, run, now = Date.now(), repo = repoSlug(config.root), requests = requestsDir() }) {
  if (snapshotProblem(dir, now)) return null;
  const snap = readSnapshot(dir);
  const root = real(config.root);
  const prefix = config.branchPrefix || "";
  const claims = readClaims(dir, snap, now);
  const checkouts = real(checkoutsDir(dir));
  // A run checkout belongs to its run's issue: an open issue claims it, as pruneCheckouts leaves it to the issue's cleanup.
  const runByKey = new Map(listRuns(dir).map((r) => [fileKey(r.run), r]));
  const ofRun = (p) => {
    const r = runByKey.get(path.basename(p));
    return r ? { run: r.run, issue: r.ref?.issue ?? null } : {};
  };
  const reqRoot = real(requests);
  const draftReqDir = real(stateOf(dir).place("requests"));
  const unavailable = [];
  const orphans = [];
  const notApm = [];
  const git = (...args) => run("git", ["-C", config.root, ...args]);
  const old = (at) => at != null && now - at >= ORPHAN_GRACE_MS;
  const add = (item, claimed, at) => {
    if (claimed || !old(at)) return;
    orphans.push({ ...item, ageMs: Math.max(0, now - at) });
  };
  // Folders of APM's items, for the workspaces and projects over them: path -> orphaned?
  const known = new Map();
  const apmParents = new Set([real(path.join(root, config.worktreeDir || ".worktrees")), checkouts, reqRoot, draftReqDir]);
  // The repository's shared New request place (`<state>/requests`): claimed while it exists, so cleanup keeps its workspace.
  if (fs.existsSync(draftReqDir)) known.set(draftReqDir, false);

  // 1. Worktrees: an APM branch or a run checkout is APM's, any other is not.
  const listed = git("worktree", "list", "--porcelain");
  const held = new Set();
  for (const block of (listed.ok ? listed.out : "").split(/\n\s*\n/)) {
    const wt = /^worktree (.+)$/m.exec(block)?.[1];
    if (!wt || real(wt) === root) continue;
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null;
    if (branch) held.add(branch);
    const p = real(wt);
    const owner = isInside(p, checkouts) ? ofRun(p) : {};
    const issue = (branch ? issueOf(prefix, branch) : null) ?? owner.issue ?? null;
    const gone = /^prunable/m.test(block) || !fs.existsSync(wt);
    if (issue == null && !isInside(p, checkouts)) {
      notApm.push({ kind: "worktree", path: wt, branch, why: "not on an APM branch and not a run checkout" });
      continue;
    }
    // A maintainer's worktree next to the checkout must not make the shared parent folder APM's.
    if (issue != null && !isInside(root, path.dirname(p))) apmParents.add(path.dirname(p));
    const item = { kind: "worktree", path: wt, branch, issue, ...(owner.run ? { run: owner.run } : {}), prunable: gone, ...(gone ? {} : { sizeKb: sizeKb(run, wt) }) };
    const claimed = isClaimed({ issue, branch, path: wt, run: owner.run }, claims);
    known.set(p, !claimed);
    add(item, claimed, gone ? 0 : mtime(wt) ?? 0);
  }

  // 2. Local branches on an APM name that no worktree holds.
  const refs = git("for-each-ref", "--format=%(refname:short)\t%(committerdate:unix)", "refs/heads/");
  for (const line of (refs.ok ? refs.out : "").split("\n")) {
    const [branch, unix] = line.split("\t");
    const issue = branch ? issueOf(prefix, branch) : null;
    if (issue == null || held.has(branch)) continue;
    add({ kind: "branch", branch, issue }, isClaimed({ issue, branch }, claims), Number(unix) * 1000);
  }

  // 3. Folders of run checkouts that git no longer lists, and request scratch folders.
  const folders = (parent, kind) => {
    let names = [];
    try {
      names = fs.readdirSync(parent);
    } catch (e) {
      ignore("no such folder: nothing in it", e);
    }
    return names.map((n) => ({ kind, path: path.join(parent, n) }));
  };
  const agentsOf = (args) => listing(run, args, ["agents"]);
  const mine = agentsOf(["ls", "-g", "--background", "--label", `apm.repo=${repo}`, "--json"]);
  const reqAgents = agentsOf(["ls", "-g", "--background", "--label", `apm.request=${repo}`, "--json"]);
  let everyone = null;
  for (const f of folders(checkouts, "folder")) {
    if (known.has(real(f.path))) continue; // git lists it: the worktree item covers it
    const owner = ofRun(f.path);
    const claimed = isClaimed({ path: f.path, ...owner }, claims);
    known.set(real(f.path), !claimed);
    add({ ...f, ...owner, sizeKb: sizeKb(run, f.path) }, claimed, mtime(f.path));
  }
  const reqClaimed = (target) => {
    let claimed = (reqAgents || []).some((a) => a.cwd && isInside(real(a.cwd), target));
    if (!claimed && mtime(target) != null && old(mtime(target))) {
      // Another repository's request agent may own the folder: ask for every agent once.
      everyone ??= listing(run, ["ls", "-g", "--background", "--json"], ["agents"]);
      claimed = everyone == null || everyone.some((a) => a.cwd && isInside(real(a.cwd), target));
    }
    return claimed;
  };
  for (const f of folders(reqRoot, "request")) {
    const here = real(f.path);
    const claimed = reqClaimed(here);
    known.set(here, !claimed);
    add({ ...f, sizeKb: sizeKb(run, f.path) }, claimed, mtime(f.path));
  }
  // Legacy shared request scratch directory (`~/.cache/apm/requests`): an orphan once no live agent uses it.
  if (fs.existsSync(reqRoot)) {
    const claimed = reqClaimed(reqRoot);
    known.set(reqRoot, !claimed);
    add({ kind: "request", path: requests, sizeKb: sizeKb(run, requests) }, claimed, mtime(requests));
  }

  // 4. Run agents (unarchived): a run that is over, or an issue that is no longer open. Request agents are live requests.
  if (mine == null) unavailable.push("Paseo agents");
  for (const a of mine || []) {
    const l = a.labels ?? {};
    if (!l["apm.run"] && !l["apm.issue"]) continue;
    const issue = l["apm.issue"] ? Number(l["apm.issue"]) : null;
    const item = { kind: "agent", agentId: a.id, run: l["apm.run"] ?? null, issue, path: null, title: a.title ?? null, running: busy(a) };
    const claimed = isClaimed(item, claims);
    add(item, claimed, Date.parse(a.createdAt) || null);
  }

  // 5. Workspaces and projects inside APM's roots.
  const scoped = (p) => p && [...apmParents].some((r) => isInside(p, r));
  const over = (kind, rows) => {
    if (rows == null) {
      unavailable.push(`Paseo ${kind}s`);
      return;
    }
    for (const w of rows) {
      const wp = dirOf(w);
      if (!wp || w.archivedAt || w.archived) continue;
      const p = real(wp);
      if (!scoped(p)) continue;
      const exists = fs.existsSync(wp);
      const id = w[`${kind}Id`] ?? w.id;
      const item = { kind, [`${kind}Id`]: id, path: wp, title: w.name ?? w.title ?? null, exists };
      if (!known.has(p) && exists) {
        notApm.push({ ...item, why: "its folder is under APM's roots but no APM item" });
        continue;
      }
      // A workspace of a live run is claimed by id; over an orphaned folder or a gone folder it is an orphan.
      const claimed = isClaimed({ workspaceId: kind === "workspace" ? id : null, path: wp }, claims) || (exists && known.get(p) === false);
      add(item, claimed, (Date.parse(w.createdAt) || mtime(wp)) ?? 0);
    }
  };
  over("workspace", listing(run, ["workspace", "ls", "--background", "--json"], ["workspaces"]));
  over("project", listing(run, ["project", "ls", "--json"], ["projects"]));

  const kept = Object.entries(readKept(dir)).filter(([n]) => !claims.issues.has(Number(n))).flatMap(([n, items]) => (Array.isArray(items) ? items : []).map((l) => ({ issue: Number(n), ...l })));
  return { orphans, notApm, kept, claims, unavailable, requests: reqRoot };
}

const KB = (kb) => (kb == null ? "" : kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${kb} KB`);
const AGE = (ms) => (ms >= 86_400_000 ? `${Math.floor(ms / 86_400_000)}d` : ms >= 3_600_000 ? `${Math.floor(ms / 3_600_000)}h` : `${Math.floor(ms / 60_000)}m`);

// Match a cleanup.json `kept` record's `what` string against a found orphan, using real() for paths.
// The prefix of a `what` string names its kind; each parser reads the rest.
const KEPT_PREFIXES = {
  "worktree ": (rest) => ({ kind: "worktree", path: real(rest) }),
  "checkout ": (rest) => {
    const m = /^(.*?)\s+\(run\s+([^)]+)\)$/.exec(rest);
    return { kind: "checkout", path: real((m ? m[1] : rest).trim()), run: m ? m[2].trim() : null };
  },
  "branch ": (rest) => ({ kind: "branch", branch: rest }),
  "agent ": (rest) => ({ kind: "agent", agentId: rest.split(/\s+/)[0] }),
  "project ": (rest) => ({ kind: "project", path: real(rest) }),
};

function parseKeptWhat(what) {
  const s = String(what || "").trim();
  const prefix = Object.keys(KEPT_PREFIXES).find((p) => s.startsWith(p));
  return prefix ? KEPT_PREFIXES[prefix](s.slice(prefix.length).trim()) : null;
}

const samePath = (orphan, parsed) => Boolean(orphan.path) && real(orphan.path) === parsed.path;

// Per parsed kind: does this orphan match it?
const KEPT_MATCHERS = {
  worktree: (orphan, parsed) => orphan.kind === "worktree" && samePath(orphan, parsed),
  checkout: (orphan, parsed) => (orphan.kind === "folder" || orphan.kind === "worktree") && (samePath(orphan, parsed) || Boolean(parsed.run && orphan.run && orphan.run === parsed.run)),
  branch: (orphan, parsed) => orphan.kind === "branch" && orphan.branch === parsed.branch,
  agent: (orphan, parsed) => orphan.kind === "agent" && orphan.agentId === parsed.agentId,
  project: (orphan, parsed) => orphan.kind === "project" && samePath(orphan, parsed),
};

function matchesKept(orphan, parsed) {
  return Boolean(parsed) && Object.hasOwn(KEPT_MATCHERS, parsed.kind) && KEPT_MATCHERS[parsed.kind](orphan, parsed);
}

// Merge cleanup.json `kept` records into matching `found.orphans` so a kept item is reported once with its reason.
export function mergeKeptOrphans(orphans, kept) {
  const matchedKept = new Set();
  const parsed = kept.map((k) => parseKeptWhat(k.what));
  const merged = orphans.map((o) => {
    const reasons = [];
    for (let i = 0; i < kept.length; i++) {
      if (matchesKept(o, parsed[i])) {
        matchedKept.add(i);
        if (kept[i].why && !reasons.includes(kept[i].why)) reasons.push(kept[i].why);
      }
    }
    return reasons.length ? { ...o, keptWhy: reasons.join("; ") } : o;
  });
  const unmatchedKept = kept.filter((_, i) => !matchedKept.has(i));
  return { orphans: merged, unmatchedKept };
}

// The first words of an item's line, per kind; a kind with no entry is a checkout folder.
const ORPHAN_LABELS = {
  agent: (o) => `agent ${o.agentId}`,
  branch: (o) => `branch ${o.branch}`,
  workspace: (o) => `workspace ${o.workspaceId}`,
  project: (o) => `project ${o.projectId}`,
  worktree: (o) => `worktree ${o.path}`,
  request: (o) => `request folder ${o.path}`,
};

// One line per item: what, where or which id, and size and age.
export function describeOrphan(o) {
  const what = Object.hasOwn(ORPHAN_LABELS, o.kind) ? ORPHAN_LABELS[o.kind](o) : `checkout folder ${o.path}`;
  const path_ = o.path && (o.kind === "workspace" || o.kind === "project") ? ` ${o.path}` : "";
  const bits = [o.issue ? `#${o.issue}` : null, KB(o.sizeKb) || null, o.ageMs != null ? AGE(o.ageMs) : null, o.kind === "project" || o.kind === "workspace" ? (o.exists ? null : "folder gone") : null, o.keptWhy || null].filter(Boolean);
  return `${what}${path_}${bits.length ? ` (${bits.join(", ")})` : ""}`;
}

// `apm-flow cleanup --orphans`: find, remove, report. { text, code }: code 1 when something was kept, 2 when there is no
// usable engine snapshot (nothing is removed then).
export function cleanupOrphans({ config, dir, run, force = false, json = false, ...rest }) {
  const problem = snapshotProblem(dir, rest.now);
  if (problem) return { code: 2, text: `apm-flow cleanup --orphans: ${problem}` };
  const found = findOrphans({ config, dir, run, ...rest });
  const out = removeOrphans(found, { run, config, dir, force, claims: () => readClaims(dir, readSnapshot(dir), rest.now), requests: found.requests });
  const code = out.kept.length ? 1 : 0;
  if (json) return { code, text: JSON.stringify({ removed: out.removed, kept: out.kept, notApm: found.notApm, unavailable: found.unavailable }, null, 2) };
  const lines = [
    ...out.removed.map((o) => `removed ${describeOrphan(o)}`),
    ...out.kept.map((k) => `kept    ${describeOrphan(k.item)}: ${k.why}`),
    ...found.notApm.map((n) => `not APM's, left alone: ${n.kind} ${n.path ?? n.branch} (${n.why})`),
    ...found.unavailable.map((u) => `could not list ${u}`),
  ];
  return { code, text: out.removed.length || out.kept.length ? lines.join("\n") : ["nothing to clean", ...lines].join("\n") };
}

const ORDER = ["agent", "worktree", "branch", "folder", "request", "workspace", "project"];

// Removes what `findOrphans` found. `claims()` re-reads the engine's files; an item that became claimed is skipped.
// Returns { removed, kept: [{ item, why }] }. Never touches `notApm`.
export function removeOrphans(found, { run, claims, config, dir, force = false }) {
  const git = (cwd, ...args) => {
    const r = run("git", ["-C", cwd, ...args]);
    if (!r.ok) throw new Error(r.out);
    return r.out;
  };
  // The heads of the merged PRs of a branch name, looked up once per branch; a failed lookup counts as none.
  const merged = new Map();
  const mergedHeads = (branch) => () => {
    if (!branch) return [];
    if (!merged.has(branch)) {
      const r = run("gh", ["pr", "list", "--state", "merged", "--head", branch, "--json", "headRefOid"]);
      let heads = [];
      try {
        if (r.ok) heads = (JSON.parse(r.out) || []).map((p) => p.headRefOid).filter(Boolean);
      } catch (e) {
        ignore("no merged PR heads: only a remote ref or the default branch makes it safe", e);
      }
      merged.set(branch, heads);
    }
    return merged.get(branch);
  };
  const removed = [];
  const kept = [];
  const keep = (item, why) => kept.push({ item, why });
  const reqRoot = real(found.requests ?? requestsDir());
  const roots = [real(checkoutsDir(dir)), reqRoot];
  const paseo = (args) => {
    const r = run("paseo", args);
    if (!r.ok) throw new Error(r.out);
  };
  const removeFolder = (item) => {
    // Only the legacy request root itself or a folder directly inside a root APM owns, and never one git still lists as a worktree.
    const p = real(item.path);
    if (p !== reqRoot && !roots.some((r) => path.dirname(p) === r)) return "it is outside APM's folders";
    if (fs.existsSync(path.join(p, ".git"))) return "git still lists it as a worktree";
    fs.rmSync(p, { recursive: true, force: true });
    return undefined;
  };
  // One remover per kind: it returns why the item stays, or nothing after it removed the item. A kind with no
  // remover is reported as removed, as before.
  const removers = {
    agent: (item) => {
      if (item.running && !force) return "its agent is running (--force stops it)";
      if (item.running) run("paseo", ["stop", item.agentId]);
      paseo(["archive", item.agentId]);
      return undefined;
    },
    // After the worktrees: Paseo may delete the folder with the workspace, so archive only once git or we removed it.
    workspace: (item) => {
      if (fs.existsSync(item.path)) return "its folder still exists";
      paseo(["workspace", "archive", item.workspaceId]);
      return undefined;
    },
    worktree: (item) => {
      // A worktree whose folder is gone has nothing to lose. Never `git worktree prune`: it drops every prunable
      // entry of the repository, the not-APM ones too.
      const v = item.prunable ? { ok: true } : safeToRemove(git, item.path, mergedHeads(item.branch));
      if (!v.ok && !force) return v.reason;
      git(config.root, "worktree", "remove", ...(force ? ["--force"] : []), item.path);
      return undefined;
    },
    branch: (item) => {
      const v = safeToRemove(git, config.root, mergedHeads(item.branch), { rev: `refs/heads/${item.branch}`, worktree: false });
      if (!v.ok && !force) return v.reason;
      git(config.root, "branch", "-D", item.branch);
      return undefined;
    },
    folder: removeFolder,
    request: removeFolder,
    project: (item) => {
      if (fs.existsSync(item.path)) return "its folder still exists";
      paseo(["project", "delete", item.projectId]);
      return undefined;
    },
  };
  const sorted = [...found.orphans].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
  for (const item of sorted) {
    if (isClaimed(item, claims())) {
      keep(item, "it became claimed while this ran");
      continue;
    }
    try {
      const why = removers[item.kind]?.(item);
      if (why) {
        keep(item, why);
        continue;
      }
      removed.push(item);
    } catch (e) {
      keep(item, `it could not be removed (${firstLine(e)})`);
    }
  }
  return { removed, kept };
}
