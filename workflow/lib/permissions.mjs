import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitCommonDir } from "./config.mjs";
import { exampleProfile } from "./policy.mjs";
import { isUnsandboxed } from "./providers.mjs";
import { AGY_LOCAL_ROLES } from "./providers/agy.mjs";
import { hasValue, isObject } from "./providers/common.mjs";
import { PROFILE_PROVIDERS, providerFor } from "./providers/index.mjs";

export const PERMISSION_PROVIDERS = PROFILE_PROVIDERS;
export { AGY_LOCAL_ROLES };

export function permissionLocation(root, provider) {
  if (!PERMISSION_PROVIDERS.includes(provider)) throw new Error(`No local permission profile for ${provider}. Choose ${PERMISSION_PROVIDERS.join(", ")}.`);
  const gitDir = fs.realpathSync(gitCommonDir(root));
  const key = createHash("sha256").update(gitDir).digest("hex");
  const configHome = process.env.XDG_CONFIG_HOME || "";
  const base = path.isAbsolute(configHome) ? configHome : path.join(os.homedir(), ".config");
  return { gitDir, file: path.resolve(base, "apm", "repositories", key, "permissions", `${provider}.json`) };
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
  return { ...location, settings };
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
