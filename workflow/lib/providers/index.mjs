// The provider registry: each provider's identity facts, defined once in its own module and read only through
// providerFor(id) and the exports below. Adapters are leaf modules (they import nothing from engine/, policy.mjs or
// permissions.mjs). Command, tier and model tables stay in ../providers.mjs.
//
// An adapter: { id, paseoId, modes, localProfile, capabilities, protectedPaths, compile?, launchOptions?, validateRules?, tools?, headlessGaps? }
//   protectedPaths()  the provider's local settings files in a worktree (Tier 0 denies editing them, git excludes them)
//   compile(input)    the role's raw rules ({ allow, deny }) or sandbox { args, launch? }; policy.mjs fills and checks them
//   launchOptions(compiled) the Paseo create `providerOptions` of an engine run, or null. With localProfile.worktreeFile
//                           these are the two channels engine/confine.mjs delivers a role's rules through (a provider with
//                           neither declares capabilities.engineRules "broker-only")
//   validateRules     the rule grammar check of a compiled settings object
//   tools             the tool names its requests carry, by shell, edit, read, fetch, subagent (none: the union, TOOL_UNION)
//   headlessGaps      what doctor's headless check reports, from the settings files (pure: read and env come in as arguments)
//   mcp               the MCP facts `apm-flow mcp list` reads (a provider without it has no MCP inventory): format (json, jsonc,
//                     toml), serversKey, localProjects (user file's projects[path] servers), userFiles(env, home) and
//                     projectFiles(repoPath) candidate paths (the first existing wins), envAuth, credentialAuth, probe
//                     ({ command, args, format, stdoutOnError } or null), unknownDetail, and for `apm-flow mcp auth` login
//                     ({ command, args(serverName) } or null: no headless login) and loginHint(serverName) for the null case
//   modes.cli     APM mode word -> the headless command's mode value (undefined: dispatch.permissionMode does not rewrite it)
//   modes.flag    the command flag that value goes after (--permission-mode, --mode), or null
//   modes.paseo   APM mode word -> Paseo mode id where it differs from the word or its camelCase form
//   modes.bypass  this provider's mode ids that skip every permission request
//   localProfile  init: `apm-flow permissions init` applies; binary: the command a local profile can be loaded into (null:
//                 none); worktreeFile: the compiled settings file in a run's worktree;
//                 settingsDir: the directory of its user and repository settings.json; initial: the empty profile
//                 `permissions init` writes; validate(settings) and expected: the shape check and the text of its error;
//                 example(compileImplementer): the `--example` profile (the function returns the compiled implement
//                 settings, which policy.mjs supplies); runCwd(args)?: the folder `permissions run` starts in;
//                 supports(options): whether a command takes the profile (after the binary, sandbox and plan checks
//                 permissions.mjs shares); apply(command, profile): the command with the profile loaded;
//                 runHint?: why `permissions run` refuses the provider
//   quota         { pooled, banner, pool(match) }: the provider's own quota banner (agy's pools, muse's subscription window); recovery reads rejections by them
//   usageProbe?   { command, args }: a CLI that prints the provider's usage windows when Paseo reports none (muse: `muse usage --json`)
//   paseoModel(model, thinking) -> { model, thinking, notes }: the Paseo model and thinking ids of APM's words
//   asyncQuestion(request)  identifies a dismissible provider question that duplicates the worker report channel
//   outputSchema  true: the Paseo create call takes an outputSchema for this provider
//   localEnvPath  true: `identity session --provider` writes env.PATH into localProfile.worktreeFile
//   keepsModelFrontmatter true: an installed agent .md keeps its `model:` key
//   observableSkills true: Paseo timeline skill-load entries are understood by skillsIn() (false/omitted: skillsLoaded returns null)
//   settingsBinary the command name that takes the kit's `--settings` rule file (agy)
//   capabilities  what APM can do at the provider: "supported", "broker-only" (only the broker enforces it),
//                 "escalate" (only outside the provider sandbox, after the broker approves; codex browser) or "none"
//                 sessionMcp is the exception: "supported", "unsupported" or "unknown" (does Paseo apply the create option
//                 `mcpServers` for this provider). It is not a gap of the rules and stays out of capabilityGaps();
//                 the doctor check mcp.sessionServers reads it, and only when mcp.servers is set.
//   sessionMcpHttp "may-drop": Paseo starts this provider over ACP and can drop an http server without an error (see sessionMcpHttpDrop)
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

// The APM provider id for a Paseo provider id (`antigravity` is `agy`, `codebuddy-code` is `codebuddy`); an unknown id stays.
export const apmProviderId = (paseoId) => ADAPTERS.find((a) => a.paseoId === paseoId)?.id ?? paseoId;

// Whether Paseo's create call takes an outputSchema for a Paseo provider id.
export const acceptsOutputSchema = (paseoId) => ADAPTERS.some((a) => a.paseoId === paseoId && a.outputSchema === true);

// Whether the Paseo backend can observe skill loads for a provider target (`agy:gemini`, `muse`, `opencode`, ...).
export const hasObservableSkills = (target) => providerFor(String(target ?? "").split(":")[0].toLowerCase())?.observableSkills === true;

// The providers `apm-flow permissions init` applies to, and the compiled settings files in a run's worktree.
export const PROFILE_PROVIDERS = ADAPTERS.filter((a) => a.localProfile.init).map((a) => a.id);
export const SETTINGS_PROVIDERS = ADAPTERS.filter((a) => a.localProfile.settingsDir).map((a) => a.id);
export const WORKTREE_SETTINGS = ADAPTERS.flatMap((a) => a.protectedPaths());

// The tool names the broker reads a request by, for a provider with no list of its own (muse, opencode, a profile-only
// provider, none): the union of every adapter's `tools`, plus the shell names Paseo sends for providers without an adapter list.
const CATEGORIES = ["shell", "edit", "read", "fetch", "subagent"];
export const TOOL_UNION = Object.fromEntries(CATEGORIES.map((k) => [k, [...new Set([...(k === "shell" ? ["Shell", "shell"] : []), ...ADAPTERS.flatMap((a) => a.tools?.[k] ?? [])])]]));
// The tool names of a provider's requests; id may be a target ("agy:pool").
export const toolsFor = (id) => providerFor(String(id ?? "").split(":")[0])?.tools ?? TOOL_UNION;

// The capabilities of a provider that are not "supported": { rules: "broker-only", ... }, {} when none. sessionMcp is not
// listed: it matters only to a machine with mcp.servers, so provider.capabilities must not warn on every machine.
export const capabilityGaps = (id) => Object.fromEntries(Object.entries(providerFor(id)?.capabilities ?? {}).filter(([k, v]) => k !== "sessionMcp" && v !== "supported"));

// Whether Paseo applies `mcpServers` for a provider target: "supported", "unsupported" or "unknown" (no adapter, no evidence).
export const sessionMcpSupport = (id) => providerFor(String(id ?? "").split(":")[0])?.capabilities?.sessionMcp ?? "unknown";

// "may-drop" for a provider that Paseo starts over ACP: Paseo removes every http server when the agent reports no http
// support (`mcpCapabilities.http === false`), without an error. null for any other provider. Pure data, read by doctor.
export const sessionMcpHttpDrop = (id) => providerFor(String(id ?? "").split(":")[0])?.sessionMcpHttp ?? null;

// Whether a provider (an id or a target such as "agy:pool") can run a browser: "supported", or "escalate" (only outside
// its sandbox, after the broker approves the request; codex). Only "none" cannot. A provider with no adapter, or one that
// does not declare the capability, is unknown and counts as able, so a custom provider keeps working.
export const canRunBrowser = (id) => providerFor(String(id ?? "").split(":")[0])?.capabilities?.browser !== "none";
