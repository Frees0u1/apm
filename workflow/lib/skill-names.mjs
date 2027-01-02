// The skills every role may load with no permission wait: the repository's configured design, writing and self-review skills and the
// kit's own workflow skills (the `skills/` folder of the package). Matching is by exact name; no wildcard is ever made.
// Kept apart from skills.mjs so the provider adapters (tool-rules.mjs) can import it without a cycle.
import { SCHEMA } from "../../shared/config-schema.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { roleRules } from "./config/permission-entries.mjs";

// The package root (workflow/lib/ is two levels below it). config.mjs is not imported: it reaches the provider adapters.
const PACKAGE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

// Read once per process: the kit's skills folder does not change while the engine runs, and the broker asks per request.
let kitCache;
const kitSkills = () => {
  if (kitCache) return kitCache;
  const dir = path.join(PACKAGE_DIR, "skills");
  try {
    kitCache = fs.readdirSync(dir).filter((d) => fs.existsSync(path.join(dir, d, "SKILL.md"))).sort();
  } catch {
    kitCache = [];
  }
  return kitCache;
};

const reviewSkill = SCHEMA.fields.selfReview.fields.skill;
const reviewName = new RegExp(reviewSkill.pattern);

export function selfReviewSkill(config) {
  const name = config?.selfReview?.skill;
  if (name === undefined) return reviewSkill.default;
  return typeof name === "string" && reviewName.test(name) ? name : null;
}

// config: the repository config. Returns the de-duplicated names, empty ones removed.
export function configuredSkills(config) {
  const ds = config?.designSkills || {};
  const doc = config?.docSkills && typeof config.docSkills === "object" ? Object.values(config.docSkills) : [];
  const selfReview = config?.selfReview?.enabled === true ? [selfReviewSkill(config)] : [];
  const names = [ds.primary, ...(Array.isArray(ds.secondary) ? ds.secondary : []), ...doc, ...selfReview, ...kitSkills()];
  return [...new Set(names.filter((n) => typeof n === "string" && n.trim() !== "").map((n) => n.trim()))];
}

// A maintainer rule `skill configured` that is not an allow (deny or ask) for the role: the compiled policy must then
// leave out the Skill allow rules, or the provider would load the skill before the broker is asked.
export const skillAllowOverridden = (config, role) => roleRules(config, role).some((r) => r?.match === "skill configured" && r.decision !== "allow");
