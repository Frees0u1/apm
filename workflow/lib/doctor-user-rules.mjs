// Doctor check for provider user-level allow rules that bypass the sandbox and broker on engine runs.
// Read-only: never writes, moves or deletes any file in the user rules directory.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../../shared/ignore.mjs";
import { decide } from "./broker.mjs";
import { brokerContext, requestFor } from "./explain.mjs";
import { POLICY_ROLES, rolePolicy } from "./policy.mjs";
import { parseTarget, roleProviders } from "./providers.mjs";
import { PROVIDER_IDS, providerFor } from "./providers/index.mjs";
import { supervisorCandidates } from "./engine/supervisor-agent.mjs";
import { stateDir } from "./state.mjs";

const MAX_SHOWN = 10;
const REGISTRY_COMMANDS = new Set(["npm", "go", "pip", "uv"]);

// Roles in the current config that can run on `provider` (worker roles via roleProviders, supervisor via candidates).
export function rolesForProvider(config, provider) {
  return POLICY_ROLES.filter((role) => {
    const targets = role === "supervisor" ? supervisorCandidates(config) : roleProviders(config, role);
    return targets.some((t) => parseTarget(t).provider === provider);
  });
}

function readRuleFiles(dir, ext, { exists, readdir, read }) {
  if (!exists(dir)) return { readable: true, texts: [] };
  let names;
  try {
    names = readdir(dir);
  } catch (e) {
    ignore(`cannot list user rules directory ${dir}`, e);
    return { readable: false, texts: [] };
  }
  const files = [...names].filter((n) => typeof n === "string" && n.endsWith(ext)).sort();
  const texts = [];
  for (const name of files) {
    const full = path.join(dir, name);
    try {
      const text = read(full);
      if (typeof text === "string") texts.push(text);
    } catch (e) {
      ignore(`cannot read user rules file ${name}`, e);
    }
  }
  return { readable: true, texts };
}

function collectAllowRules(texts, parseAllowRules) {
  const seen = new Set();
  const out = [];
  for (const text of texts) {
    for (const rule of parseAllowRules(text)) {
      if (!seen.has(rule.command)) {
        seen.add(rule.command);
        out.push(rule);
      }
    }
  }
  return out;
}

function findUnapproved(allowRules, { config, provider, roles, grants, cwd, state }) {
  const roleStates = roles.map((role) => ({
    role,
    policy: rolePolicy(config, role),
    ctx: brokerContext(config, { role, provider, cwd, state }),
  }));
  const unapproved = [];
  for (const rule of allowRules) {
    const request = requestFor({ command: rule.command });
    const needsRegistry = REGISTRY_COMMANDS.has(rule.words[0]);
    const blockedRoles = roleStates
      .filter((rs) => {
        const ctx = needsRegistry ? brokerContext(config, { role: rs.role, provider, cwd, state, request }) : rs.ctx;
        return decide({ run: { role: rs.role, provider }, policy: rs.policy, grants, request, ctx }).decision !== "approve";
      })
      .map((rs) => rs.role);
    if (blockedRoles.length) unapproved.push({ command: rule.command, roles: blockedRoles });
  }
  return unapproved;
}

function resolveOpts(config, opts) {
  const cwd = opts.cwd ?? config.root;
  const state = opts.state ?? (config.root ? stateDir(config.root) : null);
  const env = opts.env ?? process.env;
  const home = opts.home ?? (process.env.HOME || os.homedir());
  const exists = opts.exists ?? fs.existsSync;
  const readdir = opts.readdir ?? ((d) => fs.readdirSync(d));
  const read = opts.read ?? ((f) => (fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null));
  return { grants: opts.grants ?? [], cwd, state, env, home, exists, readdir, read, rulesDir: opts.rulesDir ?? null };
}

function formatWarning(id, spec, provider, unapproved) {
  const display = spec.displayDir || "$CODEX_HOME/rules";
  const ext = spec.ext || ".rules";
  const shown = unapproved.slice(0, MAX_SHOWN).map((u) => `\`${u.command}\` (${u.roles.join(", ")})`).join("; ");
  const more = unapproved.length > MAX_SHOWN ? `; and ${unapproved.length - MAX_SHOWN} more` : "";
  const label = spec.name || provider;
  return {
    id,
    ok: false,
    level: "warn",
    detail: `${unapproved.length} user-level allow rule(s) in ${display} skip the sandbox and broker: ${shown}${more}`,
    fix: `Review ${display}/*${ext} and remove allow rules that ${label} engine runs must not bypass. If you remove a rule, ${label} asks again for that command in every project, also outside APM. APM never edits the rules file.`,
  };
}

// Evaluate user-level allow rules for one provider against the broker for every role that runs on it.
// Returns null when no role runs on `provider` or the provider has no userRules adapter hook.
export function providerUserRulesCheck(config, provider, opts = {}) {
  const spec = providerFor(provider)?.userRules;
  if (!spec) return null;
  const roles = rolesForProvider(config, provider);
  if (!roles.length) return null;

  const r = resolveOpts(config, opts);
  const id = `${provider}.userRules`;
  const display = spec.displayDir || "$CODEX_HOME/rules";
  const { readable, texts } = readRuleFiles(r.rulesDir ?? spec.dir(r.env, r.home), spec.ext || ".rules", r);
  if (!readable) return { id, ok: true, level: "warn", detail: `not checked: ${display} is not readable in this session`, fix: null };

  const allowRules = collectAllowRules(texts, spec.parseAllowRules);
  if (!allowRules.length) return { id, ok: true, level: "warn", detail: `no user-level allow rules in ${display}`, fix: null };

  const unapproved = findUnapproved(allowRules, { config, provider, roles, grants: r.grants, cwd: r.cwd, state: r.state });
  if (!unapproved.length) return { id, ok: true, level: "warn", detail: `${allowRules.length} user-level allow rule(s) in ${display}, all approved by the broker`, fix: null };

  return formatWarning(id, spec, provider, unapproved);
}

// Run user-rules checks for every registered provider that defines a userRules hook and runs at least one role.
export function providerUserRulesChecks(config, opts = {}) {
  return PROVIDER_IDS.map((id) => providerUserRulesCheck(config, id, opts)).filter(Boolean);
}
