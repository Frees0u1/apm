// The local permission gate of the Eva experiments (workflow/spec/config.md, "Eva experiment permissions").
// A grant exists only as `repos.<owner/repo>.experiments.eva` in settings.yml, written by hand. The gate reads the raw
// file again on each call. It never reads the effective config and keeps no cache, so a revoked grant stops at once.
// It imports no experiment code: each experiment feature calls experimentGrant before its first side effect.
import path from "node:path";
import { stateDirOf } from "./config/paths.mjs";
import { parseSettings } from "./config/settings.mjs";

// Every capability starts off. A new capability is a new entry here, and its default stays false.
export const EVA_CAPABILITIES = Object.freeze(["replay", "issueIntake", "strategyTrials", "rollout"]);

const NODE_KEYS = ["enabled", ...EVA_CAPABILITIES];
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const deny = (reason) => ({ allowed: false, reason });

// The problems of one `experiments.eva` node: a list of reasons, empty for a valid node. The node is closed.
function nodeProblems(node) {
  if (!isObj(node)) return ["experiments.eva is not a mapping"];
  const problems = [];
  for (const [key, value] of Object.entries(node)) {
    if (!NODE_KEYS.includes(key)) problems.push(`experiments.eva.${key} is an unknown key`);
    else if (typeof value !== "boolean") problems.push(`experiments.eva.${key} is not true or false`);
  }
  return problems;
}

// { allowed, reason } for one capability of one repository. `reason` says why the answer is no, or what allowed it.
export function experimentGrant({ env = process.env, slug, capability } = {}) {
  if (typeof slug !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(slug)) return deny("the repository is not an owner/repo name");
  if (!EVA_CAPABILITIES.includes(capability)) return deny(`${String(capability)} is not an Eva capability`);
  const { raw, file, error } = parseSettings(env);
  if (error) return deny(`settings.yml cannot be read: ${error}`);
  if (!raw) return deny(`no settings.yml at ${file}; every experiment stays off`);
  const repos = raw.repos;
  if (!isObj(repos) || !isObj(repos[slug])) return deny(`settings.yml has no repos.${slug} entry`);
  const experiments = repos[slug].experiments;
  if (experiments === undefined) return deny(`repos.${slug}.experiments is not set`);
  if (!isObj(experiments)) return deny(`repos.${slug}.experiments is not a mapping`);
  const unknown = Object.keys(experiments).filter((k) => k !== "eva");
  if (unknown.length) return deny(`repos.${slug}.experiments.${unknown[0]} is an unknown key`);
  const problems = nodeProblems(experiments.eva);
  if (problems.length) return deny(`repos.${slug}: ${problems[0]}`);
  if (experiments.eva.enabled !== true) return deny(`repos.${slug}.experiments.eva.enabled is not true`);
  if (experiments.eva[capability] !== true) return deny(`repos.${slug}.experiments.eva.${capability} is not true`);
  return { allowed: true, reason: `repos.${slug}.experiments.eva grants ${capability}` };
}

// The storage folder of one capability of one repository: <state directory>/experiments/eva/<capability>.
// It asks the gate first and throws the gate's reason on a no. It makes no folder: the experiment feature does that
// after it has this path. The folder key is the state directory key, so it follows the existing state layout.
export function experimentDir({ env = process.env, slug, capability } = {}) {
  const grant = experimentGrant({ env, slug, capability });
  if (!grant.allowed) throw new Error(`Eva experiment storage is refused: ${grant.reason}`);
  return path.join(stateDirOf(slug, env), "experiments", "eva", capability);
}
