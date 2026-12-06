// Where the personal config of a repository lives (docs/architecture-v2/04-config-and-runtime-state.md 4.3):
//   ${APM_CONFIG_HOME:-${XDG_CONFIG_HOME:-~/.config}/apm}/repos/<owner>/<repo>/
//     profiles/<name>.yml   local profiles (run policy)
//     active                the selected profile's name
//     runtime.json          typed, expiring runtime entries
//     permissions.yml       permission grants, applied under every profile
//     backup/               copies written by apm-flow migrate
// The key is owner/repo from origin, so every clone and worktree of a repository shares one set. APM_CONFIG_HOME
// replaces the whole base (tests point it at a temporary directory).
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function configHome(env = process.env) {
  if (env.APM_CONFIG_HOME) return path.resolve(env.APM_CONFIG_HOME);
  const xdg = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config");
  return path.join(xdg, "apm");
}

// owner/repo -> its directory; a repository without a remote is local/<name>, as repoSlug gives it.
export function repoConfigDir(slug, env = process.env) {
  const [owner, ...rest] = String(slug).split("/");
  const name = rest.join("/");
  if (!owner || !name || [owner, name].some((p) => p === "." || p === ".." || /[\\]/.test(p) || p.includes("/"))) throw new Error(`not a repository slug: ${JSON.stringify(slug)}`);
  return path.join(configHome(env), "repos", owner, name);
}

// The state directory (operational data, events.jsonl), as workflow/lib/state.mjs computes it.
export function stateDirOf(slug, env = process.env) {
  const base = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), ".local", "state");
  return path.join(base, "apm", String(slug).replace("/", "-"));
}

export const PROFILE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
// Optional repository-committed profile templates: override or extend the kit's built-in templates. Never a config layer.
export const TEMPLATES_DIR = ".github/apm/profiles";
// Built-in profile templates shipped with the APM kit (available in every repository without copying them).
export const KIT_TEMPLATES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "templates", "profiles");
