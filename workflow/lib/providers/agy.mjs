// Antigravity CLI: action(target) rules; it cannot ask, so only its rules apply. A command rule matches word by word
// from the start, a regex rule the whole raw command line. The read rules refuse write flags and anything the shell could
// expand (see the git and gh regexes): agy matches before the shell runs.
import path from "node:path";
import { EFFORT_LEVELS } from "../protocol.mjs";
import { checkCommands, isObject, regexEscape, ruleLists, WORD } from "./common.mjs";

// The roles a local profile may extend.
export const AGY_LOCAL_ROLES = ["implementer"];
// The local profile: { roles: { implementer: { allow, deny } } }. agy has no `binary`: a run gets its rules from
// `apm-flow agy-settings`, so `permissions run` refuses it with `runHint`.
const localProfile = {
  init: true, binary: null, worktreeFile: null, settingsDir: null,
  initial: { roles: {} },
  expected: "roles.implementer with allow or deny lists of strings",
  validate: (settings) => Object.keys(settings).length === 1 && isObject(settings.roles) &&
    Object.entries(settings.roles).every(([role, value]) => AGY_LOCAL_ROLES.includes(role) && ruleLists(value, ["allow", "deny"])),
  example: () => ({ roles: { implementer: { allow: [] } } }),
  runHint: "Use apm-flow agy-settings --role <role> for AGY.",
};

// The quota banner of agy's own pools (the match carries the reset time in groups 1-3) and the pool a match belongs to.
const QUOTA_BANNER = /(?:Individual|Third-party) quota reached\. Please (?:switch to Gemini models or )?upgrade your subscription to increase your limits\.(?: Resets in (?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s)?\.?)?/i;
const quotaPool = (match) => (match.startsWith("Individual") ? "agy:gemini" : match.startsWith("Third-party") ? "agy:claude-gpt" : null);
// Antigravity encodes effort in the model name; Paseo splits it into model plus thinking.
// Paseo 0.20.2 / agy 1.5.30 thinking limits: orchestrator models accept no thinking; Claude and Gemini Carbon stop at
// high; Gemini Neon and Hydrogen stop at xhigh (no Antigravity model accepts max).
const EFFORT_SUFFIX = new RegExp(`^(.*)-(${EFFORT_LEVELS.join("|")})$`, "i");
const HIGH_ONLY = /^(?:claude-|gemini-4-carbon$)/;
const NO_THINKING = /^gemini-pro-orchestrator(?:-|$)/;
function paseoModel(model, thinking, { explicitEffort = false } = {}) {
  const notes = [];
  let m = model;
  let t = thinking;
  const s = EFFORT_SUFFIX.exec(m);
  if (s) {
    m = s[1];
    t = explicitEffort && thinking ? thinking : s[2].toLowerCase();
  }
  if (t && NO_THINKING.test(m)) {
    notes.push(`${m} on antigravity takes no thinking option (asked ${t})`);
    t = null;
  } else if (t) {
    const max = HIGH_ONLY.test(m) ? "high" : "xhigh";
    if (EFFORT_LEVELS.indexOf(t) > EFFORT_LEVELS.indexOf(max)) {
      notes.push(`${m || "default"} on antigravity stops at thinking ${max} (asked ${t})`);
      t = max;
    }
  }
  return { model: m, thinking: t, notes };
}

export const AGY_RULES = {
  read: [
    "read_file({repo})", "read_file({worktree})", "read_file({state})", "read_file({skills})",
    `command(regex:git (diff|show|log|diff-tree)( (--|${WORD}|-${WORD}|--[A-Za-np-z0-9_./:@~%=+-][A-Za-z0-9_./:@~%=+-]*|--o[A-Za-tv-z0-9_./:@~%+-][A-Za-z0-9_./:@~%=+-]*|--ou[A-Za-su-z0-9_./:@~%=+-][A-Za-z0-9_./:@~%=+-]*))*)`,
    // The help rule's fixed forms (the broker's helpQuery): plain lowercase words only, the help flag last, and for git
    // only `git <sub> --help` with one subcommand (any other shape runs the subcommand). The gh
    // built-in list and the npm and node forms stay with the broker (a read-only role has no node or npm rule).
    "command(regex:git help( [a-z][a-z0-9-]*)?)", "command(regex:git (--help|-h|[a-z][a-z0-9-]* --help))",
    "command(regex:man( [0-9][a-z0-9]*)? [A-Za-z0-9][A-Za-z0-9._+-]*)",    "command(git status)", "command(git rev-parse)", "command(git merge-base)", "command(git ls-files)", "command(git ls-remote)",
  ],
  // agy matches word by word (`lint:skills` is not the word `lint`) and a headless run cannot ask, so the broker's test
  // classifiers are regex rules here, every word limited to plain characters (no shell operators, quotes or globs).
  test: [
    "command({test})", "command({setup})",
    `command(regex:node( --[A-Za-z0-9-]+(=${WORD})?| --import ${WORD})* --test( ${WORD})+)`,
  ],
  write: ["write_file({worktree})"],
  git: [
    ...["add", "commit", "fetch", "pull", "merge", "rebase", "cherry-pick", "revert", "stash", "checkout", "switch", "reset", "restore", "rm", "mv", "branch", "worktree"].map((c) => `command(git ${c})`),
    // A linked worktree's own git directory and the shared objects, refs and logs; never the shared config or hooks.
    "write_file({gitdir})", "write_file({gitcommon}/objects)", "write_file({gitcommon}/refs)", "write_file({gitcommon}/logs)", "write_file({gitcommon}/packed-refs)",
  ],
  push: ["command(git push)"],
  "gh-read": [
    "command(regex:gh api repos/(\\{owner\\}|\\{repo\\}|[A-Za-z0-9_/:@~%=+-]|\\.[A-Za-z0-9_:@~%=+-])+( --paginate| --slurp)*)",
    "command(regex:gh pr view( [0-9]+)?( --json [A-Za-z,]+| --comments)*)",
    "command(regex:gh issue view( [0-9]+)?( --json [A-Za-z,]+| --comments)*)",
    "command(regex:gh pr diff( [0-9]+)?( --name-only| --patch)*)",
    "command(regex:gh pr checks( [0-9]+)?( --required)?)",
    "command(regex:gh run view [0-9]+( --log-failed| --log| --job [0-9]+)*)",
    "command(regex:gh run list( --branch [A-Za-z0-9_./:@~%+][A-Za-z0-9_./:@~%+-]*| --limit [0-9]+| --workflow [A-Za-z0-9_./:@~%+][A-Za-z0-9_./:@~%+-]*| --status [a-z_]+)*)",
  ],
  "gh-write": ["command(gh pr create)", "command(gh pr edit)", "command(gh pr comment)", "command(gh issue create)", "command(gh issue edit)", "command(gh issue comment)", "command(gh run rerun)"],
  state: [],
  primary: ["write_file({repo})"],
  install: ["command(npm install -g)", "command(npm i -g)"],
  "paseo-plugin": ["command(paseo plugin)"],
  admin: [],
};
// agy: an agent other than the supervisor never puts an issue in Ready or Backlog (a regex rule reads the whole line).
export const AGY_APPROVE_WORK_DENY = [
  "command(regex:.*gh issue (create|edit) .*(-l ?|--label[= ]|--add-label[= ])['\"]?([^ '\"]*,)?([Rr][Ee][Aa][Dd][Yy]|[Bb][Aa][Cc][Kk][Ll][Oo][Gg])(['\",].*| .*)?)",
  "command(regex:.*apm-flow issue-state [^ ]+ ([Rr][Ee][Aa][Dd][Yy]|[Bb][Aa][Cc][Kk][Ll][Oo][Gg])( .*)?)",
];
// agy: an agent other than the supervisor never sets Blocked on an issue or PR (hand back a needs-user report instead).
export const AGY_BLOCKED_DENY = [
  "command(regex:.*gh (issue|pr) (create|edit) .*(-l ?|--label[= ]|--add-label[= ])['\"]?([^ '\"]*,)?[Bb][Ll][Oo][Cc][Kk][Ee][Dd](['\",].*| .*)?)",
  "command(regex:.*apm-flow (issue-state|pr-label) [^ ]+ [Bb][Ll][Oo][Cc][Kk][Ee][Dd]( .*)?)",
];
// The merge invariant for agy, in every role's group of the kit's agy settings.
export const AGY_TIER0_DENY = ["command(gh pr merge)", "command(apm-flow merge)", "command(node bin/apm-flow.mjs merge)"];

// The rules the test capability gains from the configured checks: the command and plain-word arguments.
const checkRules = (config) => checkCommands(config).map((c) => `command(regex:${regexEscape(c)}( (--|-?-?${WORD}))*)`);
const apmRule = (c) => `command(apm-flow ${c})`;

// The raw (placeholders unfilled) rules of a role, plus the pieces the kit's rule file is made of: byCap (the rules of each
// capability, a group of the file) and apmAllow/deny (the role's own group). c: { role, caps, config, apm }.
function compile({ role, caps, config, apm }) {
  const byCap = Object.fromEntries(caps.map((c) => [c, [...(AGY_RULES[c] || []), ...(c === "test" ? checkRules(config) : [])]]));
  const apmAllow = apm.allow.map(apmRule);
  // The supervisor is the one role that may put an issue in Ready, Backlog, or Blocked.
  const deny = [...AGY_TIER0_DENY, ...(role === "supervisor" ? [] : [...AGY_APPROVE_WORK_DENY, ...AGY_BLOCKED_DENY]), ...apm.deny.map(apmRule)];
  return { allow: [...Object.values(byCap).flat(), ...apmAllow], deny, byCap, apmAllow };
}

export default {
  id: "agy",
  paseoId: "antigravity",
  modes: { cli: { "accept-edits": "accept-edits", auto: "auto", plan: "plan" }, flag: "--mode", paseo: {}, bypass: ["full-access"] },
  localProfile,
  // engineRules: Paseo's Antigravity provider takes no rules, settings or arguments at create, and no worktree file of agy
  // is known to be read, so only the broker confines an engine run (headless runs get `--settings`).
  // askChannel: Paseo runs `agy acp`, which sends permission requests to Paseo so the broker answers them.
  // sessionMcp: agy runs as `agy acp`, and Paseo 0.22.2 `providers/acp-agent.js` sets `supportsMcpServers: true` for an ACP
  // provider by default (a provider option can change it; not checked for agy). `acpMcpServers()` drops every http server
  // when the agent reports `mcpCapabilities.http === false`, without an error: sessionMcpHttp "may-drop".
  capabilities: { sessionMcp: "supported", rules: "supported", paths: "supported", sandbox: "supported", askChannel: "supported", modes: "supported", engineRules: "broker-only", browser: "supported" },
  sessionMcpHttp: "may-drop",
  // The rules of every capability, whatever a role's policy lists (the groups of the kit's rule file).
  allRules: AGY_RULES,
  // Quota: pooled (a bare "agy" target covers every pool), banner (the text of a rejection) and pool(match).
  quota: { pooled: true, banner: QUOTA_BANNER, pool: quotaPool },
  paseoModel,
  // agy's `ask_question` tool duplicates the worker report channel: the broker denies it so the agent reports `needs-user`.
  asyncQuestion: (request) => request.kind === "question" && request.name === "ask_question",
  // The command name that takes the kit's `--settings` rule file.
  settingsBinary: "agy",
  observableSkills: true,
  checkRules,
  protectedPaths: () => [],
  compile,
  tools: {
    shell: ["command", "run_command"],
    edit: ["write_file", "edit_file"],
    read: ["read_file", "view_file", "list_dir", "grep_search", "find_by_name"],
    fetch: ["search_web", "read_url_content"],
    subagent: ["invoke_subagent", "define_subagent", "run_workflow", "swarm"],
  },
  mcp: {
    format: "json",
    serversKey: "mcpServers",
    localProjects: false,
    userFiles: (env, home) => [path.join(home, ".gemini", "config", "mcp_config.json")],
    projectFiles: (repoPath) => [path.join(repoPath, ".agents", "mcp_config.json")],
    envAuth: null,
    // A server with this `authProviderType` is checked with Google Application Default Credentials.
    credentialAuth: { authProviderType: "google_credentials" },
    probe: null,
    unknownDetail: "agy has no interactive OAuth token store for non-Google servers",
    login: null,
    loginHint: (name) => `agy has no OAuth login for "${name}"; authorize it with claude or codex and use a static header`,
  },
};
