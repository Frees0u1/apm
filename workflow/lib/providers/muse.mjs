// Muse Code: compiled to sandbox flags. Its modes are approval postures: a writer asks when no rule covers the action
// (the broker answers), a read-only role denies what no rule covers; `allowAll` turns approvals off.
import { needsNetwork, writes } from "./common.mjs";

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
  modes: { cli: undefined, flag: null, paseo: { "accept-edits": "promptUnmatched", plan: "denyUnmatched" }, bypass: ["allowAll"] },
  localProfile: { init: true, binary: "muse", worktreeFile: null, settingsDir: null },
  capabilities: { rules: "supported", paths: "broker-only", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "broker-only" },
  protectedPaths: () => [],
  // Muse models offer no thinking option through Paseo; effort only applies to headless `muse exec`.
  paseoModel: (model, thinking) => ({ model, thinking: null, notes: thinking ? [`muse effort ${thinking} runs as the model's default thinking`] : [] }),
  compile,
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
