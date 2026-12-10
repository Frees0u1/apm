// The planner's plan (docs/architecture-v3 section 4, spec: workflow/spec/states.md "Plans"). A planner reports
// `planned` with a plan in its details: a human part (goal, scope, non-goals, files and interfaces, risks, the
// acceptance criteria as a checklist, the review requirement) and, last, one ```apm-plan fenced JSON block:
//
//   {"v":1,"size":"M","ac":["AC-1 …"],"nonGoals":["…"],"paths":["workflow/lib/engine/**"],
//    "review":{"reviewers":[{"focus":"…","paths":["workflow/lib/engine/**"]}],"why":"…"}}
//
// The engine publishes it as the issue comment `<!-- apm:report -->` + `<!-- apm:plan -->` (publisher.mjs) and sets the
// issue's Size label from it. A plan counts only from a trusted comment (a maintainer, or the App with `identity: app`).
// Before an implementer starts, a maintainer comment or body edit newer than the plan makes it stale (the engine plans
// again); once an implementer is bound to the issue the plan is frozen (later comments go to the implementer as turns).
import path from "node:path";
import { DEFAULT_CRITICAL_PATHS } from "../../shared/config-schema.mjs";
import { hasMarker } from "../../shared/markers.mjs";
import { isMaintainer, isSignalItem, isTrustedActor, marker } from "./protocol.mjs";
import { providerNames } from "./providers.mjs";

export const PLAN_FENCE = "apm-plan";
export const PLAN_MARKER = marker("plan");
export { DEFAULT_CRITICAL_PATHS };
const DEFAULT_SIZES = ["Size:S", "Size:M", "Size:L"];
const KEYS = ["v", "size", "ac", "nonGoals", "paths", "review"];

const labelNames = (issue) => (issue?.labels || []).map((l) => (typeof l === "string" ? l : l?.name));
// The size labels of the repository, smallest first (the catalog's `size` group); the kit's three without one.
export const sizesOf = (config) => {
  const sizes = (config?.labels || []).filter((l) => l.group === "size").map((l) => l.name);
  return sizes.length ? sizes : DEFAULT_SIZES;
};
// The label a plan's size names: the full label (`Size:M`) or the part after `Key:` (`M`); null when it names none.
export const sizeLabel = (size, sizes) => (typeof size === "string" ? sizes.find((s) => s === size || s.split(":").pop() === size) ?? null : null);
// The issue's size label, or null.
export const issueSize = (issue, config) => labelNames(issue).find((n) => sizesOf(config).includes(n)) ?? null;
// A plan of the largest size is a tracker: its child issues are the work, nobody implements the parent.
export const isSplit = (plan, config) => sizeLabel(plan?.size, sizesOf(config)) === sizesOf(config).at(-1);

const strings = (v, { min = 0 } = {}) => Array.isArray(v) && v.length >= min && v.every((s) => typeof s === "string" && s.trim());

// A path or glob as a concrete path, so two globs can be compared (`workflow/lib/engine/**` -> `workflow/lib/engine/x/x`).
const concrete = (p) => p.replace(/\{([^,}]*)[^}]*\}/g, "$1").replace(/\*\*/g, "x/x").replace(/[*?]/g, "x").replace(/\/+$/, "");
const globMatch = (file, glob) => {
  try {
    return path.matchesGlob(file, glob);
  } catch {
    return false;
  }
};
// Whether a planned path (a file, a folder or a glob) and a critical glob overlap: either side covers the other.
export function pathsOverlap(planned, critical) {
  const forms = (p) => [p, concrete(p), `${concrete(p)}/x`];
  return forms(planned).some((f) => globMatch(f, critical)) || forms(critical).some((f) => globMatch(f, planned));
}
// The planned paths (the plan's and its reviewers') that touch review.criticalPaths.
export function criticalHits(plan, criticalPaths = DEFAULT_CRITICAL_PATHS) {
  const planned = [...new Set([...(plan?.paths || []), ...(plan?.review?.reviewers || []).flatMap((r) => r?.paths || [])])].filter((p) => typeof p === "string");
  return planned.filter((p) => criticalPaths.some((c) => pathsOverlap(p, c)));
}

// The problems of a plan block (empty when it is valid). opts: { sizes, maxReviewers, criticalPaths }.
export function validatePlan(p, { sizes = DEFAULT_SIZES, maxReviewers = 2, criticalPaths = DEFAULT_CRITICAL_PATHS } = {}) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return ["the plan block is not a JSON object"];
  const errors = [];
  const extra = Object.keys(p).filter((k) => !KEYS.includes(k));
  if (extra.length) errors.push(`unknown keys: ${extra.join(", ")}`);
  if (p.v !== 1) errors.push("v must be 1");
  if (!sizeLabel(p.size, sizes)) errors.push(`size is one of ${sizes.map((s) => s.split(":").pop()).join(", ")}`);
  if (!strings(p.ac, { min: 1 })) errors.push("ac lists the acceptance criteria: at least one non-empty string");
  if (!strings(p.nonGoals)) errors.push("nonGoals is a list of strings (empty when there are none)");
  if (!strings(p.paths, { min: 1 })) errors.push("paths lists the files, folders or globs the change will likely touch: at least one");
  const r = p.review;
  if (!r || typeof r !== "object" || Array.isArray(r)) errors.push("review is {reviewers: [{focus, paths}], why}");
  else {
    if (!Array.isArray(r.reviewers)) errors.push("review.reviewers is a list (empty for none)");
    else {
      if (r.reviewers.length > maxReviewers) errors.push(`review.reviewers: at most review.maxReviewers (${maxReviewers})`);
      r.reviewers.forEach((x, i) => {
        if (!x || typeof x.focus !== "string" || !x.focus.trim() || !strings(x.paths, { min: 1 }) || Object.keys(x).some((k) => !["focus", "paths"].includes(k))) errors.push(`review.reviewers[${i}] is {focus, paths: [at least one]}`);
      });
    }
    if (typeof r.why !== "string" || !r.why.trim()) errors.push("review.why says why this many reviewers (required, also for none)");
    if (Object.keys(r).some((k) => !["reviewers", "why"].includes(k))) errors.push("review has only reviewers and why");
    const hits = criticalHits(p, criticalPaths);
    if (Array.isArray(r.reviewers) && !r.reviewers.length && hits.length) errors.push(`the change touches review.criticalPaths (${hits.join(", ")}): at least one reviewer`);
  }
  return errors;
}

// The options validatePlan takes, from the effective config.
export const planOptions = (config) => ({ sizes: sizesOf(config), maxReviewers: config?.review?.maxReviewers ?? 2, criticalPaths: config?.review?.criticalPaths ?? DEFAULT_CRITICAL_PATHS });

// The last ```apm-plan block in the text: { plan, errors } (plan null unless it is valid).
export function extractPlan(text, opts = {}) {
  const source = String(text || "").replace(/\r\n?/g, "\n");
  const block = [...source.matchAll(new RegExp("```" + PLAN_FENCE + "[ \\t]*\\n([\\s\\S]*?)\\n?```", "g"))].at(-1);
  if (!block) return { plan: null, errors: [`no \`\`\`${PLAN_FENCE} block`] };
  let plan;
  try {
    plan = JSON.parse(block[1]);
  } catch (e) {
    return { plan: null, errors: [`the plan block is not valid JSON: ${e.message}`] };
  }
  const errors = validatePlan(plan, opts);
  return { plan: errors.length ? null : plan, errors };
}

// The newest trusted plan comment among an issue's comment items ({ body, at, login, bot }), or null.
export const latestPlanItem = (items, config) =>
  [...(items || [])].filter((i) => hasMarker(i.body, "plan") && isTrustedActor(i.login, i.bot, config)).sort((a, b) => String(a.at).localeCompare(String(b.at))).at(-1) ?? null;

// Where the issue stands on its plan (the planning trigger and admit()'s plan gate):
//   { ok: true, state: "valid", plan, at, size }       a trusted, valid plan newer than every maintainer input
//   { ok: false, state: "missing" | "invalid" | "stale", reason, since }
// since: when the issue last changed in a way a plan must follow (created, the plan itself, the maintainer's newest
// comment or body edit), so a planner run admitted after it already covers it. The issue comes from the snapshot
// (items: comments, lastEditedAt/editor: the body's last edit); a body edit by an unknown editor counts as the
// maintainer's. A frozen plan (an implementer is bound) is not judged here: the engine stops looking at it.
export function planState(issue, config) {
  const items = issue?.items || [];
  const item = latestPlanItem(items, config);
  if (!item) return { ok: false, state: "missing", reason: `#${issue?.number} has no plan`, since: issue?.created_at ?? null };
  const { plan, errors } = extractPlan(item.body, planOptions(config));
  if (!plan) return { ok: false, state: "invalid", reason: `the plan of #${issue.number} is invalid: ${errors.join("; ")}`, since: item.at };
  const opts = { maintainers: config.maintainers || [], agents: providerNames(config) };
  const said = items.filter((i) => i.at > item.at && isSignalItem(i, opts) && (i.body || "").trim()).map((i) => i.at);
  const edited = issue.lastEditedAt && issue.lastEditedAt > item.at && (!issue.editor || isMaintainer(issue.editor, opts.maintainers)) ? [issue.lastEditedAt] : [];
  const newer = [...said, ...edited].sort().at(-1);
  if (newer) return { ok: false, state: "stale", reason: `the maintainer changed #${issue.number} after its plan (${edited.includes(newer) ? "the body" : "a comment"} at ${newer})`, since: newer };
  return { ok: true, state: "valid", plan, at: item.at, size: sizeLabel(plan.size, sizesOf(config)) };
}

// The plan block as the planner writes it, for the skill and tests.
export const planBlock = (plan) => "```" + PLAN_FENCE + "\n" + JSON.stringify(plan) + "\n```";
// The plan comment's body as the publisher posts it: both markers lead (the report's and the plan's).
export const withPlanMarker = (comment) => comment.replace(/^(<!-- apm:report -->\n)(?:<!-- apm:plan -->\n)?/, `$1${PLAN_MARKER}\n`);
