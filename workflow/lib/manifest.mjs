// The command manifest (spec: workflow/spec/permissions.md). Every apm-flow
// command declares the capabilities it needs and the roles that may call it. A sub-command entry overrides its
// command's entry; a sub-command without its own entry takes the command's. roles: [] means only the maintainer runs
// it (by hand or from the board). The policy compiler (policy.mjs) and the permission broker (broker.mjs) read this
// table, so no permission template lists apm-flow commands by hand. test/workflow-manifest.test.mjs fails when a
// command of bin/apm-flow.mjs has no entry, or when a role's policy lacks a capability its commands need.

const WORKERS = ["implementer", "verifier", "reviewer", "planner", "setup", "follow-up"];
const ALL = [...WORKERS, "supervisor"];
const WRITERS = ["implementer", "setup"];
const SUPERVISOR = ["supervisor"];
const NONE = [];

const e = (caps, roles, subs) => ({ caps, roles, ...(!roles.length ? { ask: true } : {}), ...(subs ? { subs } : {}) });
const read = e(["read"], ALL);
const actions = (names, entry = read) => Object.fromEntries(names.split(" ").map((name) => [name, entry]));
const admin = e(["admin"], NONE);

export const MANIFEST = {
  help: e([], ALL),
  version: e([], ALL),
  setup: e(["admin", "gh-write", "install"], NONE),
  init: e(["admin", "write"], NONE),
  config: read,
  repos: e(["read"], ALL, { list: read, prune: admin }),
  mcp: read,
  profile: e(["read"], ALL, { ...actions("ls list show diff export"), use: admin, drain: admin, "drop-provider": admin, new: admin, set: admin, unset: admin, edit: admin, save: admin }),
  settings: e(["read"], ALL, { get: read, set: admin, unset: admin, edit: admin }),
  override: e(["read"], ALL, { ls: read, list: read, add: admin, rm: admin }),
  pause: e(["state"], SUPERVISOR),
  resume: admin,
  defer: e(["state"], SUPERVISOR),
  undefer: e(["state"], SUPERVISOR),
  rules: e(["read"], ALL, { add: e(["state"], SUPERVISOR), rm: e(["state"], SUPERVISOR), done: e(["state"], SUPERVISOR) }),
  "follow-up": e(["read"], ALL, { list: read, show: read, add: e(["state"], SUPERVISOR), edit: e(["state"], SUPERVISOR), missing: admin, schedule: e(["state"], SUPERVISOR), remove: e(["state"], SUPERVISOR), report: e(["state"], SUPERVISOR), try: e(["state"], SUPERVISOR), seen: e(["state"], NONE) }),
  runtime: e(["read"], ALL, { ls: read, list: read, prune: e(["state"], SUPERVISOR), rm: e(["state"], SUPERVISOR), extend: e(["state"], SUPERVISOR), allow: admin }),
  migrate: admin,
  model: read,
  doctor: e(["read", "gh-read"], ALL),
  // The full test run of the implementer: `commands.test` of the default branch, inside a host-wide test slot.
  test: e(["test"], ["implementer"]),
  // Removes worktrees, branches, folders and Paseo items: only the maintainer runs it.
  cleanup: admin,
  permissions: e(["read"], ALL, { ...actions("ls list path policy"), init: admin, grant: admin, revoke: admin, entry: admin, run: admin, explain: read, replay: read, match: read, rules: read }),
  // `skills check <pr>`: the skills the PR requires against the skills its issue's implementer runs loaded (skill-check.mjs).
  skills: e(["admin"], NONE, { ...actions("install update uninstall", admin), list: read, check: e(["read", "gh-read"], ["implementer", "verifier", "supervisor"]) }),
  labels: e(["admin", "gh-write"], NONE, { sync: admin, check: e(["read", "gh-read"], ALL) }),
  schedule: admin,
  hooks: e(["admin"], NONE, { install: admin, uninstall: admin, status: read }),
  // No role runs `identity token`: it prints an installation token. The gh and git wrappers run it as their own
  // subprocess, which the broker never sees, so no role needs the entry.
  identity: e(["admin"], NONE, { check: e(["read", "gh-read"], ALL), path: read, facts: read, prompt: read, guide: admin, keys: admin, session: admin, run: admin, token: admin }),
  memory: e(["read"], ALL, { prune: e(["state"], SUPERVISOR), add: e(["state"], SUPERVISOR), collect: e(["state", "gh-read"], SUPERVISOR) }),
  status: e(["read", "gh-read"], ALL),
  pool: e(["read", "gh-read"], ALL),
  promote: e(["gh-write"], SUPERVISOR),
  hold: e(["state"], SUPERVISOR, { list: read, ls: read }),
  // The supervisor may pause one piece of work; only a maintainer resumes or closes it (engine/work.mjs).
  work: e(["state"], SUPERVISOR, { pause: e(["state"], SUPERVISOR), resume: admin, close: admin, handback: admin }),
  supervisor: e(["state"], SUPERVISOR, { claim: e(["state"], SUPERVISOR), release: e(["state"], SUPERVISOR), "dead-letters": read, start: e(["state", "gh-read"], SUPERVISOR), mode: admin, approve: admin, allow: admin, answer: admin, grant: e(["state"], SUPERVISOR), checkpoint: read, status: read, watch: read, say: e(["state"], SUPERVISOR), ack: e(["state"], SUPERVISOR), defect: e(["state"], SUPERVISOR), summary: read }),
  start: e(["state"], SUPERVISOR),
  // The maintainer's instruction to the bound implementer, through the engine's inbox. The command itself refuses any
  // caller that is not the supervisor session or a maintainer's own gh login (workflow/lib/engine/relay.mjs).
  say: e(["state", "gh-write"], SUPERVISOR),
  admit: read,
  decide: e(["state"], SUPERVISOR, { list: read, show: read, recommend: e(["state"], SUPERVISOR) }),
  engine: e(["read"], ALL, { ...actions("status runs asks run signals line merge-queue panel serve"), ...actions("rebuild-line project broker non-blocking", admin), tick: e(["state", "gh-read"], SUPERVISOR), ack: e(["state"], SUPERVISOR), cancel: admin, retry: admin, handoff: admin, permission: admin, quiesce: admin }),
  // The engine merges; by hand only the maintainer (Tier 0 denies it to every agent).
  merge: e(["gh-read", "gh-write"], NONE),
  // Parks or releases an epic: the maintainer only (the command also refuses an agent session and a non-maintainer login).
  epic: e(["gh-write", "state"], NONE, { park: admin, release: admin }),
  "pr-label": e(["gh-write"], [...WRITERS, "supervisor"]),
  "issue-state": e(["gh-write"], [...WRITERS, "supervisor"]),
  // Screenshots to the pr-assets branch (the design draft's Before/After images); no shell script of the agent's own.
  "pr-assets": e(["push"], ["implementer"]),
  // The maintainer sets up the repository webhook as themselves: it needs hook admin rights the bot App has none of.
  webhook: e(["gh-write"], NONE, { setup: admin, secret: read, status: e(["gh-read"], NONE) }),
  verdict: e(["gh-write"], SUPERVISOR),
  // Maintainers wait on CI by hand; in-flow agents read `gh pr checks` instead and never run this.
  ci: e(["read", "gh-read"], NONE),
  audit: e(["gh-write"], SUPERVISOR),
  // Workers never post their own report: the engine collects and publishes it. `report` alone is the scheduled notice.
  report: e(["state", "gh-read"], NONE, { parse: read, template: read }),
  // `notify log` reads the notification log of the repository: the implementer uses it to check a notification change.
  // `notify emit` writes to it for the board, which runs as the maintainer; no agent runs it.
  notify: e(["read"], NONE, { log: e(["read"], ["implementer"]), emit: e(["state"], NONE) }),
  quota: e(["read"], ALL, { set: admin, restored: admin }),
  corrections: e(["read", "gh-read"], ALL),
  artifacts: e(["read", "gh-read"], ALL),
  request: e(["read", "gh-read"], ALL, { check: e(["read", "gh-read"], ALL), file: { ...e(["gh-write"], NONE), ask: true }, verify: e(["read", "gh-read"], ALL) }),
  review: e(["read", "gh-read"], ALL, { plan: e(["read", "gh-read"], ["implementer"]) }),
  "agy-settings": e(["state"], NONE),
  state: read,
  stats: read,
  eva: read,
  lint: read,
};

export const COMMANDS = Object.keys(MANIFEST);

// The entry for `apm-flow <command> [<sub>]` and its key ("profile use" or "profile"); null for an unknown command.
export function lookup(command, sub = null) {
  const top = Object.hasOwn(MANIFEST, command) ? MANIFEST[command] : null;
  if (!top) return null;
  if (sub && top.subs && Object.hasOwn(top.subs, sub)) return { key: `${command} ${sub}`, ...top.subs[sub] };
  if (command === "supervisor" && !sub) return { key: "supervisor", ...read };
  const { subs, ...entry } = top;
  if (command === "override" && sub) return { key: "override add", ...admin };
  return { key: command, ...entry };
}

export const allows = (entry, role) => Boolean(entry?.roles.includes(role));

// Every entry as [key, entry], sub-commands included.
export function entries() {
  const out = [];
  for (const [cmd, top] of Object.entries(MANIFEST)) {
    out.push([cmd, { caps: top.caps, roles: top.roles, ...(top.ask ? { ask: true } : {}) }]);
    for (const [sub, x] of Object.entries(top.subs || {})) out.push([`${cmd} ${sub}`, x]);
  }
  return out;
}

// A parent prefix covers every child. Split mixed commands into named actions.
export function apmRules(role) {
  const allow = [];
  const deny = [];
  const ask = [];
  for (const [cmd, top] of Object.entries(MANIFEST)) {
    const subs = Object.entries(top.subs || {});
    if (cmd === "merge") {
      deny.push(cmd);
      continue;
    }
    if (top.ask && !subs.length) ask.push(cmd);
    if (cmd === "report") ask.push("report --force", "report --dry-run");

    const parentAllowed = !subs.some(([, x]) => x.ask) && top.roles.includes(role);
    if (parentAllowed) allow.push(cmd);
    for (const [sub, entry] of subs) {
      const key = `${cmd} ${sub}`;
      if (entry.ask) ask.push(key);
      else if (entry.roles.includes(role)) {
        if (!parentAllowed) allow.push(key);
      } else if (top.roles.includes(role)) deny.push(key);
    }
  }
  return { allow, deny, ask };
}
