import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gitCommonDir } from "./config.mjs";
import { exampleProfile } from "./policy.mjs";
import { isUnsandboxed } from "./providers.mjs";

export const PERMISSION_PROVIDERS = ["agy", "claude", "codex", "codebuddy", "muse"];
const native = { claude: "claude", codex: "codex", codebuddy: "codebuddy", muse: "muse" };
export const AGY_LOCAL_ROLES = ["implementer", "lander"];
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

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
  const initial = provider === "agy" ? { roles: {} } : provider === "claude" || provider === "codebuddy" ? { permissions: { allow: [] } } : {};
  const contents = JSON.stringify(example ? exampleProfile(provider, config) : initial, null, 2) + "\n";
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
  const booleanKeys = ["networkAccess", "allowGitMetadata"];
  const isRuleList = (rules) => Array.isArray(rules) && rules.every((r) => typeof r === "string" && r.trim());
  const lists = (value, keys) => isObject(value) &&
    Object.entries(value).every(([key, rules]) => keys.includes(key) && isRuleList(rules));
  const valid = isObject(settings) && (provider === "codex"
    ? Object.entries(settings).every(([key, value]) => booleanKeys.includes(key) && typeof value === "boolean")
    : provider === "muse"
      ? Object.entries(settings).every(([key, value]) => (key === "sandboxNetwork" && ["enabled", "unrestricted", "proxy-only", "restricted"].includes(value)) || (key === "disableSandbox" && typeof value === "boolean"))
      : Object.keys(settings).length === 1 && (provider === "agy"
        ? isObject(settings.roles) && Object.entries(settings.roles).every(([role, value]) =>
          AGY_LOCAL_ROLES.includes(role) && lists(value, ["allow", "deny"]))
        : lists(settings.permissions, ["allow", "deny", "ask"])));
  if (!valid) {
    const expected = provider === "codex" ? "networkAccess and allowGitMetadata booleans"
      : provider === "muse" ? "a sandboxNetwork mode (enabled, unrestricted, proxy-only or restricted) and a disableSandbox boolean"
        : provider === "agy" ? "roles.implementer or roles.lander with allow or deny lists of strings"
          : "permissions with allow, deny or ask lists of strings";
    throw new Error(`${location.file}: expected ${expected}`);
  }
  return { ...location, settings };
}

const hasOption = (args, options) => args.some((arg) => options.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
const hasValue = (args, flags, value) => args.some((arg, i) => flags.some((flag) =>
  arg === `${flag}=${value}` || (arg === flag && args[i + 1] === value)));

export function permissionRunCwd(provider, args) {
  if (provider !== "codex") return undefined;
  let cwd;
  for (let i = 0; i < args.length && args[i] !== "--"; i++) {
    const arg = args[i];
    if (arg === "--cd" || arg === "-C") cwd = args[++i];
    else if (arg.startsWith("--cd=")) cwd = arg.slice(5);
    else if (arg.startsWith("-C")) cwd = arg.slice(2).replace(/^=/, "");
  }
  return cwd;
}

export function supportsLocalPermissions(command, provider) {
  if (path.basename(command[0]) !== native[provider]) return false;
  const separator = command.indexOf("--");
  const options = separator < 0 ? command : command.slice(0, separator);
  if (isUnsandboxed(options) || hasValue(options, ["--mode", "--permission-mode"], "plan")) return false;
  if (provider === "codex") {
    const exec = options.indexOf("exec");
    return exec > 0 && options[exec + 1] !== "review" && hasValue(options, ["--sandbox", "-s"], "workspace-write");
  }
  if (provider === "muse") {
    // Only a headless `muse exec` run without its own sandbox flags takes the profile's.
    return options.includes("exec") && !hasOption(options, ["--sandbox-network", "--permission-profile", "--disable-sandbox", "--yolo"]);
  }
  return !hasOption(options, ["--settings"]);
}

export function applyLocalPermissions(command, provider, profile) {
  if (!profile || !supportsLocalPermissions(command, provider)) return command;
  const args = [];
  if (provider === "muse") {
    if (profile.settings.disableSandbox) args.push("--disable-sandbox");
    else if (profile.settings.sandboxNetwork) args.push("--sandbox-network", profile.settings.sandboxNetwork);
    // Muse takes its safety flags after the `exec` subcommand, not as root options.
    const exec = command.indexOf("exec");
    return args.length && exec > 0 ? [...command.slice(0, exec + 1), ...args, ...command.slice(exec + 1)] : command;
  } else if (provider !== "codex") {
    if (Object.values(profile.settings.permissions).some((rules) => rules.length)) args.push("--settings", profile.file);
  } else {
    if (Object.hasOwn(profile.settings, "networkAccess")) args.push("-c", `sandbox_workspace_write.network_access=${profile.settings.networkAccess}`);
    if (profile.settings.allowGitMetadata) args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([profile.gitDir])}`);
  }
  return args.length ? [command[0], ...args, ...command.slice(1)] : command;
}
