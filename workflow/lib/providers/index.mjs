// The provider registry: each provider's identity facts, defined once in its own module and read only through
// providerFor(id) and the exports below. Adapters are leaf modules (they import nothing from engine/, policy.mjs or
// permissions.mjs). Command, tier and model tables stay in ../providers.mjs.
//
// An adapter: { id, paseoId, modes, localProfile, capabilities }
//   modes.cli     APM mode word -> the headless command's mode value (undefined: dispatch.permissionMode does not rewrite it)
//   modes.flag    the command flag that value goes after (--permission-mode, --mode), or null
//   modes.paseo   APM mode word -> Paseo mode id where it differs from the word or its camelCase form
//   modes.bypass  this provider's mode ids that skip every permission request
//   localProfile  init: `apm-flow permissions init` applies; binary: the command a local profile can be loaded into (null:
//                 none); worktreeFile: the compiled settings file in a run's worktree;
//                 settingsDir: the directory of its user and repository settings.json
//   capabilities  what APM can do at the provider: "supported", "broker-only" (only the broker enforces it) or "none"
import agy from "./agy.mjs";
import claude from "./claude.mjs";
import codebuddy from "./codebuddy.mjs";
import codex from "./codex.mjs";
import muse from "./muse.mjs";
import opencode from "./opencode.mjs";

const ADAPTERS = [claude, codex, agy, codebuddy, opencode, muse];
const BY_ID = new Map(ADAPTERS.map((a) => [a.id, a]));

export const PROVIDER_IDS = ADAPTERS.map((a) => a.id);
// Every bypass mode id of every provider, for a caller that knows only a mode id.
export const BYPASS_MODES = new Set(ADAPTERS.flatMap((a) => a.modes.bypass));

// The adapter of a built-in provider, or null (a provider that exists only in the profile: callers keep their fallback).
export const providerFor = (id) => BY_ID.get(id) ?? null;

// The Paseo mode id an APM mode word maps to when it differs from the word, for a Paseo provider id; null otherwise.
export const paseoModeAlias = (paseoId, mode) => ADAPTERS.find((a) => a.paseoId === paseoId)?.modes.paseo[mode] ?? null;

// The providers `apm-flow permissions init` applies to, and the compiled settings files in a run's worktree.
export const PROFILE_PROVIDERS = ADAPTERS.filter((a) => a.localProfile.init).map((a) => a.id);
export const SETTINGS_PROVIDERS = ADAPTERS.filter((a) => a.localProfile.settingsDir).map((a) => a.id);
export const WORKTREE_SETTINGS = ADAPTERS.filter((a) => a.localProfile.worktreeFile).map((a) => a.localProfile.worktreeFile);

// The capabilities of a provider that are not "supported": { rules: "broker-only", ... }, {} when none.
export const capabilityGaps = (id) => Object.fromEntries(Object.entries(providerFor(id)?.capabilities ?? {}).filter(([, v]) => v !== "supported"));
