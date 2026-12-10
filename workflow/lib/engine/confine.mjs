// Worktree confinement (design 7.3, 7.4): the compiled policy of a run's role is written into the run's worktree, where
// Claude Code and CodeBuddy read it as their own local settings, so the provider itself refuses what the role may not do
// (Tier 0 invariants and the role's deny rules) before the broker is asked. Git-excluded, never committed. The broker
// stays the authority: a provider without such a file (Codex, Antigravity) is confined by its sandbox and the broker.
import fs from "node:fs";
import path from "node:path";
import { placeholderValues } from "../agysettings.mjs";
import { compile } from "../policy.mjs";

// provider -> the settings file in the worktree.
export const LOCAL_SETTINGS = { claude: ".claude/settings.local.json", codebuddy: ".codebuddy/settings.local.json" };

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
    const file = path.join(cwd, rel);
    let cur = {};
    try {
      cur = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {}
    const next = { ...cur, permissions: { ...cur.permissions, allow: out.settings.permissions.allow, deny: out.settings.permissions.deny } };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    return { file, problems: out.problems };
  } catch (e) {
    return { file: null, problems: [String(e?.message || e)] };
  }
}
