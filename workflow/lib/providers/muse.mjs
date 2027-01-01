// Muse Code: compiled to sandbox flags. Its modes are approval postures: every role asks when no rule covers the
// action (the broker answers), because no compiled rule is delivered to a Muse session in Paseo — a read-only
// `denyUnmatched` would refuse the shell commands a verifier needs just to read (`git`, `gh`, `doctor`), while the
// broker already denies the write-class caps a read-only policy lacks. `allowAll` turns approvals off.
import path from "node:path";
import { hasOption, needsNetwork, writes } from "./common.mjs";

// The modes `muse exec --sandbox-network` accepts in Muse Code 1.4.28 (checked with `muse exec --help`):
// an `unrestricted` value the kit once allowed is refused by the CLI, so it is no longer a valid profile value.
const SANDBOX_NETWORKS = ["enabled", "proxy-only", "restricted"];
// The quota banner of Muse's own subscription window. Paseo reports no usage window for Muse (the engine reads it from
// `muse usage --json`, see usageProbe below; with no usable CLI usage is unknown: admit treats it as available, never
// paused), and the engine then learns muse quota only from its own 429s, observed as
// e.g. "API error 429 […]: Subscription quota exhausted. Your usage window resets at 2026-12-14T11:47:12Z.
// (rate_limit_error)". The match names the pool; the reset time comes from the shared "resets at <ISO>" parse.
const QUOTA_BANNER = /subscription quota exhausted/i;
const quotaPool = () => null;
// The local profile: { sandboxNetwork, disableSandbox }. Muse's sandbox keeps .git and everything outside the worktree
// read-only, so the implement policy's git and gh work needs the sandbox off in the example (the maintainer's reviewed
// opt-in, never a kit default).
const localProfile = {
  init: true, binary: "muse", worktreeFile: null, settingsDir: null,
  initial: {},
  expected: "a sandboxNetwork mode (enabled, proxy-only or restricted) and a disableSandbox boolean",
  validate: (settings) => Object.entries(settings).every(([key, value]) =>
    (key === "sandboxNetwork" && SANDBOX_NETWORKS.includes(value)) || (key === "disableSandbox" && typeof value === "boolean")),
  example: () => ({ sandboxNetwork: "enabled", disableSandbox: true }),
  // Only a headless `muse exec` run without its own sandbox flags takes the profile's.
  supports: (options) => options.includes("exec") && !hasOption(options, ["--sandbox-network", "--permission-profile", "--disable-sandbox", "--yolo"]),
  apply(command, profile) {
    const args = [];
    if (profile.settings.disableSandbox) args.push("--disable-sandbox");
    else if (profile.settings.sandboxNetwork) args.push("--sandbox-network", profile.settings.sandboxNetwork);
    // Muse takes its safety flags after the `exec` subcommand, not as root options.
    const exec = command.indexOf("exec");
    return args.length && exec > 0 ? [...command.slice(0, exec + 1), ...args, ...command.slice(exec + 1)] : command;
  },
};

// Muse Code has no tool-rule settings file: its OS sandbox is set by flags. A role without `write` gets file writes off
// (the built-in :read-only profile refuses to combine with --disable-approval, so a headless run cannot use it); network
// follows the gh/push capabilities, because the default proxy-only mode can stop for an approval that a headless run
// (approvals off) can never give, which would strand `gh` and `git push` instead of asking the broker.
// Engine runs get none of this: Paseo's Muse provider takes only `providerOptions.sandbox` { enabled, network } (and
// trustWorkspace), starts Muse with its sandbox off, and has no write switch. Turning the sandbox on would also make
// everything outside the worktree read-only, the APM state directory included, so no launch option is delivered.
const compile = ({ caps }) => ({ args: [...(writes(caps) ? [] : ["--disable-write"]), "--sandbox-network", needsNetwork(caps) ? "enabled" : "restricted"] });

export default {
  id: "muse",
  paseoId: "muse",
  modes: { cli: undefined, flag: null, paseo: { "accept-edits": "promptUnmatched", plan: "promptUnmatched" }, bypass: ["allowAll"] },
  localProfile,
  // sessionMcp stays "unknown": no Paseo source shows how Paseo starts muse (Paseo 0.22.2 was not readable for it).
  capabilities: { sessionMcp: "unknown", rules: "supported", paths: "broker-only", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "broker-only", browser: "supported" },
  protectedPaths: () => [],
  // Muse models offer no thinking option through Paseo; effort only applies to headless `muse exec`.
  paseoModel: (model, thinking) => ({ model, thinking: null, notes: thinking ? [`muse effort ${thinking} runs as the model's default thinking`] : [] }),
  // Muse's `request_user_input` tool duplicates the worker report channel: the broker denies it and the agent
  // reports `needs-user` instead (headless runs also pass `--disable-request-user-input`, so they never ask it).
  asyncQuestion: (request) => request.kind === "question" && /request_user_input/.test(request.name ?? ""),
  quota: { pooled: false, banner: QUOTA_BANNER, pool: quotaPool },
  // Paseo reports no Muse usage, so the engine host reads the subscription windows from the CLI (no model turn;
  // Muse 1.4.13 and later). A missing or old CLI reports unknown usage, and the 429 banner above stays the fallback.
  usageProbe: { command: "muse", args: ["usage", "--json"] },
  observableSkills: true,
  compile,
  // Where `apm-flow mcp list` reads this provider's MCP servers and how it checks their login (pure facts, no IO).
  // Muse Code 1.4.28: user servers live under `mcpServers` in `${XDG_CONFIG_HOME:-~/.config}/muse/settings.json`,
  // project servers in the repository's `.mcp.json` (`muse mcp add --project` writes that file, checked by hand);
  // `muse mcp list --json` reports each server's `auth` (`logged-in`, `logged-out`, ...), which the shared
  // `json-list` probe parser reads alongside Codex's `auth_status`.
  mcp: {
    format: "json",
    serversKey: "mcpServers",
    localProjects: false,
    userFiles: (env, home) => [path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "muse", "settings.json")],
    projectFiles: (repoPath) => [path.join(repoPath, ".mcp.json")],
    envAuth: null,
    credentialAuth: null,
    probe: { command: "muse", args: ["mcp", "list", "--json"], format: "json-list", stdoutOnError: true },
    unknownDetail: "live OAuth status unavailable from muse mcp list",
    login: { command: "muse", args: (name) => ["mcp", "login", name] },
  },
  headlessGaps(read, root, local = {}) {
    // Muse's sandbox fails at the OS level, before any approval or broker decision. In-worktree git and gh work through
    // it, but writes outside the worktree (the APM state directory, the local profiles) are refused, so an agent-run
    // `apm-flow` command that writes state fails instead of asking the broker.
    if (local.disableSandbox) return [];
    return [
      ...(local.sandboxNetwork === "restricted" ? ["the sandbox network is restricted, so `gh` and `git push` fail (sandboxNetwork: \"enabled\" in the local profile)"] : []),
      "the sandbox keeps the filesystem outside the worktree read-only, so APM state writes (~/.local/state/apm) and other outside-worktree writes fail (disableSandbox: true in the local profile; never a kit default)",
    ];
  },
};
