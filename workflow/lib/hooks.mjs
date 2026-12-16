// Installs the optional supervisor guard into a provider's hook settings. Only providers with a PreToolUse-style hook
// (`hookSettings` in the adapter table) support it; for the others the report envelope and routing table are the guard.
import fs from "node:fs";
import path from "node:path";
import { KIT_ROOT } from "./config.mjs";
import { resolveProvider } from "./providers.mjs";

export const GUARD = path.join(KIT_ROOT, "hooks", "supervisor-guard.mjs");
const MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash|Read|Grep|Glob";
const ours = (h) => (h.hooks || []).some((x) => String(x.command || "").includes("supervisor-guard.mjs") || String(x.command || "").includes("overseer-guard.mjs"));

export function withGuard(settings, command = `node "${GUARD}"`) {
  const pre = (settings.hooks?.PreToolUse || []).filter((h) => !ours(h));
  return { ...settings, hooks: { ...settings.hooks, PreToolUse: [...pre, { matcher: MATCHER, hooks: [{ type: "command", command }] }] } };
}
export function withoutGuard(settings) {
  const pre = (settings.hooks?.PreToolUse || []).filter((h) => !ours(h));
  const hooks = { ...settings.hooks, PreToolUse: pre };
  if (!pre.length) delete hooks.PreToolUse;
  const out = { ...settings, hooks };
  if (!Object.keys(hooks).length) delete out.hooks;
  return out;
}
export const hasGuard = (settings) => (settings.hooks?.PreToolUse || []).some(ours);

export function settingsFile(config, provider, scope, root) {
  const d = resolveProvider(config, provider).hookSettings;
  if (!d) throw new Error(`${provider} has no hook support; the report envelope and routing table are its guard.`);
  return scope === "user" ? (typeof d.user === "function" ? d.user() : d.user) : path.join(root, d.project);
}
const read = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {});
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
};

export function hooks(action, config, provider, scope, root) {
  const file = settingsFile(config, provider, scope, root);
  const current = read(file);
  if (action === "status") return `${hasGuard(current) ? "installed" : "not installed"} in ${file}`;
  write(file, action === "install" ? withGuard(current) : withoutGuard(current));
  return `${action === "install" ? "installed in" : "removed from"} ${file}. It applies to sessions started with APM_ROLE=supervisor.`;
}
