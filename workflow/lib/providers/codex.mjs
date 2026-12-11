// Codex: compiled to sandbox arguments (headless) and to the same sandbox as Paseo `providerOptions` (engine runs, which
// Paseo starts with no extra arguments); no settings file in the worktree.
import path from "node:path";
import { needsNetwork, writes } from "./common.mjs";

// The sandbox of a role: read-only, or workspace-write with network by capability and the shared git directory writable
// when the policy has `git`. `args` is what a headless command line takes, `launch` the same as Paseo's Codex
// providerOptions (sandbox_mode, sandbox_workspace_write). c: { caps, vars }.
function compile({ caps, vars }) {
  const args = ["--sandbox", writes(caps) ? "workspace-write" : "read-only"];
  const launch = { sandbox_mode: args[1] };
  if (writes(caps)) {
    const network = needsNetwork(caps);
    launch.sandbox_workspace_write = { network_access: network };
    args.push("-c", `sandbox_workspace_write.network_access=${network}`);
    if (caps.includes("git") && vars.gitcommon) {
      launch.sandbox_workspace_write.writable_roots = [vars.gitcommon];
      args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify([vars.gitcommon])}`);
    }
  }
  return { args, launch };
}

export default {
  id: "codex",
  paseoId: "codex",
  modes: { cli: undefined, flag: null, paseo: {}, bypass: ["full-access", "fullAccess", "danger-full-access"] },
  localProfile: { init: true, binary: "codex", worktreeFile: null, settingsDir: null },
  capabilities: { rules: "supported", paths: "broker-only", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "supported" },
  protectedPaths: () => [],
  compile,
  launchOptions: (compiled) => compiled.launch ?? null,
  tools: { shell: ["exec_command"], edit: ["apply_patch"], read: [], fetch: [], subagent: ["spawn_agent"] },
  headlessGaps(read, root, local = {}, env = {}) {
    const config = read(path.join(env.codexHome, "config.toml")) || "";
    // The section runs up to the next header line; values such as `writable_roots = [...]` may contain brackets.
    const section = /^\[sandbox_workspace_write\][ \t]*(?:#.*)?$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(config)?.[1] ?? "";
    return (local.networkAccess ?? /^\s*network_access\s*=\s*true\b/m.test(section)) ? [] : ["the workspace-write sandbox has no network, so push and gh fail (networkAccess: true in the local profile, or [sandbox_workspace_write] network_access = true in Codex settings)"];
  },
};
