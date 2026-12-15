// The command manifest (spec: workflow/spec/permissions.md). Every apm-flow
// command declares the capabilities it needs and the roles that may call it. A sub-command entry overrides its
// command's entry; a sub-command without its own entry takes the command's. roles: [] means only the maintainer runs
// it (by hand or from the board). The policy compiler (policy.mjs) and the permission broker (broker.mjs) read this
// table, so no permission template lists apm-flow commands by hand. test/workflow-manifest.test.mjs fails when a
// command of bin/apm-flow.mjs has no entry, or when a role's policy lacks a capability its commands need.

const WORKERS = ["implementer", "verifier", "reviewer", "planner", "setup"];
const ALL = [...WORKERS, "overseer"];
const WRITERS = ["implementer", "setup"];
const OVERSEER = ["overseer"];
const NONE = [];

const e = (caps, roles, subs) => ({ caps, roles, ...(subs ? { subs } : {}) });
const read = e(["read"], ALL);
const admin = e(["admin"], NONE);

export const MANIFEST = {
  help: e([], ALL),
  version: e([], ALL),
  setup: e(["admin", "gh-write", "install"], NONE),
  init: e(["admin", "write"], NONE),
  config: read,
  repos: read,
  mcp: read,
  profile: e(["read"], ALL, { use: admin, drain: admin, new: admin, set: admin, unset: admin, edit: admin, save: admin }),
  override: e(["read"], ALL, { add: admin, rm: admin }),
  pause: e(["state"], OVERSEER),
  resume: admin,
  defer: e(["state"], OVERSEER),
  undefer: e(["state"], OVERSEER),
  rules: e(["read"], ALL, { add: e(["state"], OVERSEER), rm: e(["state"], OVERSEER), done: e(["state"], OVERSEER) }),
  runtime: e(["read"], ALL, { prune: e(["state"], OVERSEER), rm: e(["state"], OVERSEER), extend: e(["state"], OVERSEER), allow: admin }),
  migrate: admin,
  model: read,
  doctor: e(["read", "gh-read"], ALL),
  // Removes worktrees, branches, folders and Paseo items: only the maintainer runs it.
  cleanup: admin,
  permissions: e(["read"], ALL, { init: admin, grant: admin, revoke: admin, run: admin, explain: read, replay: read }),
  skills: e(["admin"], NONE, { list: read }),
  labels: e(["admin", "gh-write"], NONE, { check: e(["read", "gh-read"], ALL) }),
  schedule: admin,
  hooks: e(["admin"], NONE, { status: read }),
  // The gh and git wrappers run `identity token` inside every agent session.
  identity: e(["admin"], NONE, { check: e(["read", "gh-read"], ALL), token: read, path: read }),
  memory: e(["read"], ALL, { add: e(["state"], OVERSEER), collect: e(["state", "gh-read"], OVERSEER) }),
  status: e(["read", "gh-read"], ALL),
  pool: e(["read", "gh-read"], ALL),
  promote: e(["gh-write"], OVERSEER),
  hold: e(["state"], OVERSEER, { list: read, ls: read }),
  // The overseer may pause one piece of work; only a maintainer resumes or closes it (engine/work.mjs).
  work: e(["state"], OVERSEER, { resume: admin, close: admin }),
  overseer: e(["state"], OVERSEER, { start: e(["state", "gh-read"], OVERSEER), mode: admin, checkpoint: read, status: read, watch: read, say: e(["state"], OVERSEER) }),
  supervisor: e(["state"], OVERSEER, { start: e(["state", "gh-read"], OVERSEER), mode: admin, checkpoint: read, status: read, watch: read, say: e(["state"], OVERSEER) }),
  start: e(["state"], OVERSEER),
  // The maintainer's instruction to the bound implementer, through the engine's inbox. The command itself refuses any
  // caller that is not the overseer session or a maintainer's own gh login (workflow/lib/engine/relay.mjs).
  say: e(["state", "gh-write"], OVERSEER),
  admit: read,
  decide: e(["state"], OVERSEER, { list: read, show: read, recommend: e(["state"], OVERSEER) }),
  engine: e(["read"], ALL, { tick: e(["state", "gh-read"], OVERSEER), ack: e(["state"], OVERSEER), cancel: admin, retry: admin, handoff: admin, permission: admin }),
  // The engine merges; by hand only the maintainer (Tier 0 denies it to every agent).
  merge: e(["gh-read", "gh-write"], NONE),
  "pr-label": e(["gh-write"], [...WRITERS, "overseer"]),
  "issue-state": e(["gh-write"], [...WRITERS, "overseer"]),
  // Screenshots to the pr-assets branch (the design draft's Before/After images); no shell script of the agent's own.
  "pr-assets": e(["push"], ["implementer"]),
  // The maintainer sets up the repository webhook as themselves: it needs hook admin rights the bot App has none of.
  webhook: e(["gh-write"], NONE, { secret: read, status: e(["gh-read"], NONE) }),
  verdict: e(["gh-write"], OVERSEER),
  // Maintainers wait on CI by hand; in-flow agents read `gh pr checks` instead and never run this.
  ci: e(["read", "gh-read"], NONE),
  audit: e(["gh-write"], OVERSEER),
  // Workers never post their own report: the engine collects and publishes it. `report` alone is the scheduled notice.
  report: e(["state", "gh-read"], NONE, { parse: read, template: read }),
  quota: e(["read"], ALL, { set: admin }),
  corrections: e(["read", "gh-read"], ALL),
  artifacts: e(["read", "gh-read"], ALL),
  review: e(["read", "gh-read"], ALL, { plan: e(["read", "gh-read"], ["implementer"]) }),
  "agy-settings": e(["state"], NONE),
  state: read,
  stats: read,
  feedback: e(["gh-write"], NONE),
  lint: read,
};

export const COMMANDS = Object.keys(MANIFEST);

// The entry for `apm-flow <command> [<sub>]` and its key ("profile use" or "profile"); null for an unknown command.
export function lookup(command, sub = null) {
  const top = Object.hasOwn(MANIFEST, command) ? MANIFEST[command] : null;
  if (!top) return null;
  if (sub && top.subs && Object.hasOwn(top.subs, sub)) return { key: `${command} ${sub}`, ...top.subs[sub] };
  return { key: command, caps: top.caps, roles: top.roles };
}

export const allows = (entry, role) => Boolean(entry?.roles.includes(role));

// Every entry as [key, entry], sub-commands included.
export function entries() {
  const out = [];
  for (const [cmd, top] of Object.entries(MANIFEST)) {
    out.push([cmd, { caps: top.caps, roles: top.roles }]);
    for (const [sub, x] of Object.entries(top.subs || {})) out.push([`${cmd} ${sub}`, x]);
  }
  return out;
}

// The apm-flow commands a role may run, as allowlist prefixes: { allow: ["status", "profile", ...], deny: ["profile
// use", ...] }. A command the role may run with sub-commands it may not gets a deny rule for each of those; a sub-command
// it may run under a command it may not is allowed on its own.
export function apmRules(role) {
  const allow = [];
  const deny = [];
  for (const [cmd, top] of Object.entries(MANIFEST)) {
    const subs = Object.entries(top.subs || {});
    if (top.roles.includes(role)) {
      allow.push(cmd);
      for (const [sub, x] of subs) if (!x.roles.includes(role)) deny.push(`${cmd} ${sub}`);
    } else for (const [sub, x] of subs) if (x.roles.includes(role)) allow.push(`${cmd} ${sub}`);
  }
  return { allow, deny };
}
