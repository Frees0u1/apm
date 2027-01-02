// Worktree confinement (design 7.3, 7.4): the compiled policy of a run's role reaches the provider through its adapter:
// writes it into the run's worktree, where Claude Code and CodeBuddy read it as their own local settings, and
// `launchOptions` gives the Paseo create options (Codex sandbox, Muse network), so the provider itself refuses what the role
// may not do (Tier 0 invariants and the role's deny rules) before the broker is asked. Files are git-excluded, never
// committed. The broker stays the authority: a provider with neither channel (Antigravity, OpenCode) is confined by the broker.
// The primary checkout (the supervisor's directory) is the exception to "the run's own rules": its local settings reach every
// linked worktree of the repository, and a deny always beats an allow, so only the deny rules every role shares are written
// there; a rule of the supervisor alone (no `git push`, no edits) would block every worker.
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { placeholderValues } from "../agysettings.mjs";
import { atomicWrite } from "../atomic-write.mjs";
import { compile, POLICY_ROLES } from "../policy.mjs";
import { parseTarget } from "../providers.mjs";
import { providerFor } from "../providers/index.mjs";
import { AGENT_CONFIG_DENY } from "../providers/tool-rules.mjs";

// A linked worktree has a `.git` file pointing at the shared git directory; the primary checkout has a `.git` directory.
function isLinkedWorktree(cwd) {
  try {
    return fs.statSync(path.join(cwd, ".git")).isFile();
  } catch {
    return false;
  }
}

// The deny rules every role's compiled policy has: no worker is blocked by them.
function sharedDeny(config, provider, deny, cwd) {
  const vars = placeholderValues(config, cwd);
  const others = POLICY_ROLES.map((role) => new Set(compile(config, role, provider, vars).settings?.permissions.deny || []));
  // The agent config edit denies bind the workers only: the maintainer's own session in this checkout may edit that config.
  return deny.filter((rule) => !AGENT_CONFIG_DENY.includes(rule) && others.every((set) => set.has(rule)));
}

// The one writer of a provider's local settings file: reads the JSON object `file` holds (empty when missing or blank),
// writes what `update(current)` returns and returns the file. Whatever keys `update` keeps stay, so the writers (the
// compiled policy here, env.PATH from `identity session`) never drop each other's keys. Only a missing file counts as
// empty: an unreadable or invalid one throws `cannot read <label>` and is left untouched, since overwriting it would
// silently drop every key the user keeps there.
export function updateLocalSettings(file, update, label = file) {
  let cur = {};
  try {
    // A blank file holds no keys, so it counts as empty like a missing one.
    const text = fs.readFileSync(file, "utf8");
    if (text.trim()) cur = JSON.parse(text);
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) throw new Error("not a JSON object");
  } catch (e) {
    if (e?.code !== "ENOENT") throw new Error(`cannot read ${label}: ${e?.message || e}`);
    ignore("no settings file yet: start from empty settings", e);
  }
  const next = update(cur);
  atomicWrite(file, `${JSON.stringify(next, null, 2)}\n`);
  return file;
}

// Writes the compiled settings over the file `rel` already there (its other keys stay; its allow and deny lists are
// replaced, so a worktree reused by another role never keeps the previous role's rules). Returns the file.
function writeSettings(cwd, rel, settings, deny, replacedBy, keepAllow) {
  let replaced = null;
  const file = updateLocalSettings(
    path.join(cwd, rel),
    (cur) => {
      replaced = replacedBy?.(cur.permissions?.allow, cur.permissions?.deny) ?? null;
      // The ask rules every role shares are added to the file's own; none of the file's is dropped.
      const ask = [...new Set([...(cur.permissions?.ask ?? []), ...(settings.permissions.ask ?? [])])];
      const allow = keepAllow && cur.permissions?.allow ? cur.permissions.allow : settings.permissions.allow;
      return { ...cur, permissions: { ...cur.permissions, allow, deny, ...(ask.length ? { ask } : {}) } };
    },
    rel,
  );
  return { file, replaced };
}

const SHARES_WORKTREE = ["reviewer", "verifier"];

// The role whose compiled profile (allow and deny lists) the settings file held, other than `own`, or null.
function profileOwner(config, provider, cwd, own, linked) {
  const vars = placeholderValues(config, cwd);
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return (allow, deny) => {
    if (!allow && !deny) return null;
    // Roles that run in an implementer's worktree come first: when two roles compile to the same lists, the one that
    // could have written the file is named.
    const order = [...POLICY_ROLES].sort((a, b) => Number(SHARES_WORKTREE.includes(b)) - Number(SHARES_WORKTREE.includes(a)));
    const holds = (role) => {
      const s = compile(config, role, provider, vars).settings;
      if (!s) return false;
      const d = linked ? s.permissions.deny : sharedDeny(config, provider, s.permissions.deny, cwd);
      return same(allow, s.permissions.allow) && same(deny, d);
    };
    // A file that is the run's own profile replaced nothing, even when another role compiles to the same lists.
    if (holds(own)) return null;
    return order.find((role) => role !== own && holds(role)) ?? null;
  };
}

// Whether a bound session was created with other options than the role's policy gives now (the options apply at create,
// so only a new session takes them). A session whose binding records none (created before they were recorded) is not judged.
export const launchChanged = (agent, confined) => Boolean(agent && "launch" in agent && confined && !confined.problems?.length && JSON.stringify(agent.launch ?? null) !== JSON.stringify(confined.launch ?? null));

// The folders that more than one of `runs` works in: the file there holds one role's rules, so no refresh judges it.
export function sharedFolders(runs) {
  const count = new Map();
  for (const r of runs) if (r.cwd) count.set(r.cwd, (count.get(r.cwd) ?? 0) + 1);
  return new Set([...count].filter(([, n]) => n > 1).map(([cwd]) => cwd));
}

// Whether the settings file of run `r` in `cwd` differs from what `confineWorktree` would write now (a rule change since
// the last write). Writes nothing. Returns null when the provider has no settings file or the worktree has no git, else
// { stale, file, detail, problem }: `detail` names what differs; `problem` is set (and `stale` false) when the file or the
// compile cannot be read, so no caller overwrites it.
export function confineStale(config, r, cwd) {
  const base = parseTarget(r.provider ?? "").provider;
  const rel = providerFor(base)?.localProfile.worktreeFile;
  if (!rel || !cwd || !fs.existsSync(path.join(cwd, ".git"))) return null;
  const file = path.join(cwd, rel);
  try {
    const out = compile(config, r.role, base, placeholderValues(config, cwd));
    if (out.problems?.length || !out.settings) return { stale: false, file, problem: out.problems?.join("; ") || `${r.provider} produced no local settings` };
    let cur = {};
    try {
      const text = fs.readFileSync(file, "utf8");
      if (text.trim()) cur = JSON.parse(text);
      if (cur === null || typeof cur !== "object" || Array.isArray(cur)) throw new Error("not a JSON object");
    } catch (e) {
      if (e?.code !== "ENOENT") return { stale: false, file, problem: `cannot read ${rel}: ${e?.message || e}` };
      ignore("no settings file yet: it differs from the compile", e);
      return { stale: true, file, detail: `${rel} is missing` };
    }
    const deny = isLinkedWorktree(cwd) ? out.settings.permissions.deny : sharedDeny(config, base, out.settings.permissions.deny, cwd);
    const have = cur.permissions ?? {};
    const diffs = [];
    const same = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
    // The primary checkout's allow list is not judged: a maintainer's own session adds entries there, and only the deny and
    // ask rules every role shares matter for what the supervisor and the workers may not do.
    if (isLinkedWorktree(cwd) && !same(have.allow, out.settings.permissions.allow)) diffs.push("allow differs from the current compile");
    for (const rule of (have.deny ?? []).filter((x) => !deny.includes(x))) diffs.push(`deny holds ${rule}; the current compile does not deny it${(out.settings.permissions.ask ?? []).includes(rule) ? " (it is under ask)" : ""}`);
    for (const rule of deny.filter((x) => !(have.deny ?? []).includes(x))) diffs.push(`deny lacks ${rule}`);
    for (const rule of (out.settings.permissions.ask ?? []).filter((x) => !(have.ask ?? []).includes(x))) diffs.push(`ask lacks ${rule}`);
    return diffs.length ? { stale: true, file, detail: `${rel}: ${diffs.join("; ")}` } : { stale: false, file };
  } catch (e) {
    return { stale: false, file, problem: String(e?.message || e) };
  }
}

// Delivers the compiled policy of run `r` through the provider's channels: its settings file in the worktree (the
// adapter's localProfile.worktreeFile) and its Paseo create options (the adapter's `launchOptions`). Returns
// { file, launch, problems } or null when the provider has neither channel or the worktree has no git. Never throws: a
// worktree that cannot be written costs only the first layer.
// `backupDir`: a folder that is not the run's own (a worktree that was there before it): a settings or rules file of the
// worktree's owner that the writes would replace or delete is copied there first, and named in `backedUp`.
// `keepAllow`: the file's own allow list stays (the primary checkout, where a maintainer's own session adds entries).
export function confineWorktree(config, r, cwd, { backupDir = null, keepAllow = false } = {}) {
  const base = parseTarget(r.provider ?? "").provider;
  const adapter = providerFor(base);
  const rel = adapter?.localProfile.worktreeFile;
  if (!adapter || (!rel && !adapter.launchOptions && !adapter.worktreeFiles) || !cwd || !fs.existsSync(path.join(cwd, ".git"))) return null;
  try {
    const out = compile(config, r.role, base, placeholderValues(config, cwd));
    if (out.problems?.length) return { file: null, launch: null, problems: out.problems };
    let file = null;
    let replaced = null;
    const backedUp = [];
    const backup = (abs) => {
      if (!backupDir || !fs.existsSync(abs)) return;
      const name = path.relative(cwd, abs);
      // A retried create of the same run confines again and finds the engine's own file: the first copy is the owner's.
      if (!fs.existsSync(path.join(backupDir, name))) {
        fs.mkdirSync(path.dirname(path.join(backupDir, name)), { recursive: true });
        fs.cpSync(abs, path.join(backupDir, name), { recursive: true });
      }
      backedUp.push(name);
    };
    if (rel) {
      if (!out.settings) return { file: null, launch: null, problems: [`${r.provider} produced no local settings`] };
      backup(path.join(cwd, rel));
      const linked = isLinkedWorktree(cwd);
      const deny = linked ? out.settings.permissions.deny : sharedDeny(config, base, out.settings.permissions.deny, cwd);
      ({ file, replaced } = writeSettings(cwd, rel, out.settings, deny, profileOwner(config, base, cwd, r.role, linked), keepAllow));
    }
    // A provider's own text files (Codex execpolicy rules) are written whole: they hold only this role's rules. The primary
    // checkout (the supervisor's directory) gets none: its project files may reach the repository's other checkouts, and a
    // rule of the supervisor alone must not bind a worker.
    if (isLinkedWorktree(cwd))
      for (const f of adapter.worktreeFiles?.(out) ?? []) {
        const target = path.join(cwd, f.rel);
        const dir = path.dirname(target);
        fs.mkdirSync(dir, { recursive: true });
        // Codex loads every `*.rules` file of the folder: whatever else a run left there is not this role's rules.
        for (const name of fs.readdirSync(dir)) {
          if (name === path.basename(target)) continue;
          backup(path.join(dir, name));
          fs.rmSync(path.join(dir, name), { recursive: true, force: true });
        }
        atomicWrite(target, f.text);
        file ??= target;
      }
    return { file, launch: adapter.launchOptions?.(out) ?? null, problems: out.problems, ...(replaced ? { replaced } : {}), ...(backedUp.length ? { backedUp } : {}) };
  } catch (e) {
    return { file: null, launch: null, problems: [String(e?.message || e)] };
  }
}
