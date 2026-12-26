import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { xdgConfigBase } from "../../server/apm-paths.mjs";
import { gitCommonDir } from "./config.mjs";
import { gitDirs } from "./git-dirs.mjs";
import { exampleProfile } from "./policy.mjs";
import { isUnsandboxed } from "./providers.mjs";
import { AGY_LOCAL_ROLES } from "./providers/agy.mjs";
import { hasValue, isObject } from "./providers/common.mjs";
import { PROFILE_PROVIDERS, providerFor } from "./providers/index.mjs";

export const PERMISSION_PROVIDERS = PROFILE_PROVIDERS;
export { AGY_LOCAL_ROLES };

// The profile grants permissions, so a relative XDG_CONFIG_HOME stays ignored here: a profile read from the working tree
// could be written by an agent. Only an absolute value moves it; the rest of APM resolves a relative value (server/apm-paths.mjs).
export function permissionLocation(root, provider, env = process.env) {
  if (!PERMISSION_PROVIDERS.includes(provider)) throw new Error(`No local permission profile for ${provider}. Choose ${PERMISSION_PROVIDERS.join(", ")}.`);
  const gitDir = fs.realpathSync(gitCommonDir(root));
  const key = createHash("sha256").update(gitDir).digest("hex");
  const xdg = path.isAbsolute(env.XDG_CONFIG_HOME || "") ? env.XDG_CONFIG_HOME : "";
  return { gitDir, file: path.resolve(xdgConfigBase({ ...env, XDG_CONFIG_HOME: xdg }), "apm", "repositories", key, "permissions", `${provider}.json`) };
}

// example: the profile compiled from the implement policy (policy.mjs exampleProfile), not a hand-written file.
export function initPermissions(root, provider, { example = false, config = {} } = {}) {
  const { file } = permissionLocation(root, provider);
  const contents = JSON.stringify(example ? exampleProfile(provider, config) : providerFor(provider).localProfile.initial, null, 2) + "\n";
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(file, contents, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  return file;
}

function readFile(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

export function readPermissions(root, provider, read = readFile) {
  const location = permissionLocation(root, provider);
  const text = read(location.file);
  if (text == null) return null;
  let settings;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new Error(`${location.file}: expected valid JSON`);
  }
  const local = providerFor(provider).localProfile;
  if (!isObject(settings) || !local.validate(settings)) throw new Error(`${location.file}: expected ${local.expected}`);
  // worktreeGitDir: the git directory of a linked worktree at `root` (<primary>/.git/worktrees/<name>), "" in the primary checkout.
  return { ...location, worktreeGitDir: gitDirs(root).gitdir, settings };
}

// Why `permissions run` refuses a provider (agy), or undefined.
export const permissionRunHint = (provider) => providerFor(provider)?.localProfile.runHint;
export const permissionRunCwd = (provider, args) => providerFor(provider)?.localProfile.runCwd?.(args);

export function supportsLocalPermissions(command, provider) {
  const local = providerFor(provider)?.localProfile;
  if (!local?.binary || path.basename(command[0]) !== local.binary) return false;
  const separator = command.indexOf("--");
  const options = separator < 0 ? command : command.slice(0, separator);
  if (isUnsandboxed(options) || hasValue(options, ["--mode", "--permission-mode"], "plan")) return false;
  return local.supports(options);
}

export function applyLocalPermissions(command, provider, profile) {
  if (!profile || !supportsLocalPermissions(command, provider)) return command;
  return providerFor(provider).localProfile.apply(command, profile);
}
