// Worktree confinement (design 7.3, 7.4): the compiled policy of a run's role is written into the run's worktree, where
// Claude Code and CodeBuddy read it as their own local settings, so the provider itself refuses what the role may not do
// (Tier 0 invariants and the role's deny rules) before the broker is asked. Git-excluded, never committed. The broker
// stays the authority: a provider without such a file (Codex, Antigravity) is confined by its sandbox and the broker.
// The primary checkout (the overseer's directory) is the exception to "the run's own rules": its local settings reach every
// linked worktree of the repository, and a deny always beats an allow, so only the deny rules every role shares are written
// there; a rule of the overseer alone (no `git push`, no edits) would block every worker.
import fs from "node:fs";
import path from "node:path";
import { ignore } from "../../../shared/ignore.mjs";
import { placeholderValues } from "../agysettings.mjs";
import { compile, POLICY_ROLES } from "../policy.mjs";

// provider -> the settings file in the worktree.
export const LOCAL_SETTINGS = { claude: ".claude/settings.local.json", codebuddy: ".codebuddy/settings.local.json" };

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
  return deny.filter((rule) => others.every((set) => set.has(rule)));
}

// Writes the compiled settings for run `r` over a file already there (its other keys stay; its allow and deny lists are
// replaced, so a worktree reused by another role never keeps the previous role's rules). Returns { file, problems } or null when the provider has no such file or the policy
// does not compile. Never throws: a worktree that cannot be written costs only the first layer.
export function confineWorktree(config, r, cwd) {
  const rel = LOCAL_SETTINGS[r.provider];
  if (!rel || !cwd || !fs.existsSync(path.join(cwd, ".git"))) return null;
  try {
    const out = compile(config, r.role, r.provider, placeholderValues(config, cwd));
    if (out.problems?.length) return { file: null, problems: out.problems };
    if (!out.settings) return { file: null, problems: [`${r.provider} produced no local settings`] };
    const deny = isLinkedWorktree(cwd) ? out.settings.permissions.deny : sharedDeny(config, r.provider, out.settings.permissions.deny, cwd);
    const file = path.join(cwd, rel);
    let cur = {};
    try {
      // A blank file holds no keys, so it counts as empty like a missing one.
      const text = fs.readFileSync(file, "utf8");
      if (text.trim()) cur = JSON.parse(text);
    } catch (e) {
      // Only a missing file counts as empty settings. An unreadable or invalid one is returned as a problem by the outer
      // catch and left untouched: overwriting it would silently drop every key the user keeps there (env.PATH, say).
      if (e?.code !== "ENOENT") throw new Error(`cannot read ${rel}: ${e?.message || e}`);
      ignore("no settings file yet: start from empty settings", e);
    }
    const next = { ...cur, permissions: { ...cur.permissions, allow: out.settings.permissions.allow, deny } };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    return { file, problems: out.problems };
  } catch (e) {
    return { file: null, problems: [String(e?.message || e)] };
  }
}
