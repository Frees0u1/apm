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
import { DEFAULT_CRITICAL_PATHS, DEFAULT_DOMAINS } from "../../shared/config-schema.mjs";
import { hasMarker } from "../../shared/markers.mjs";
import { isMaintainer, isSignalItem, isTrustedActor, marker } from "./protocol.mjs";
import { labelNames } from "../../shared/queue-order.mjs";
import { providerNames } from "./providers.mjs";

export const PLAN_FENCE = "apm-plan";
export { DEFAULT_CRITICAL_PATHS };
const DEFAULT_SIZES = ["Size:S", "Size:M", "Size:L"];
const KEYS = ["v", "size", "ac", "nonGoals", "paths", "review", "children", "check", "browser"];
// `check`: the deterministic check that would have caught a bug, or why none would.
// `browser`: optional, true when an acceptance criterion needs screenshots or a real browser.
const CHECK_FORMAT = /^(lint|type|test|doctor|api|none):\s*\S/;
const CHECK_HELP = "`<lint|type|test|doctor|api>: <what it checks>` or `none: <reason>`";
const CHILD_KEYS = ["key", "title", "body", "size", "dependsOn", "type"];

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

// Whether `text` holds `command` as whole tokens: `npm run screenshots` matches in "run npm run screenshots." but not in
// "npm run screenshots-x" or "xnpm run screenshots".
function namesCommand(text, command) {
  const escaped = command.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(text);
}

// Whether the plan's work starts a browser: the planner marked it (`browser: true`), a planned path overlaps the paths
// of a `verification` entry with `browser: true` (work that changes UI code), or an acceptance criterion names the
// `command` of such an entry (a plan made before the mark existed). Only `ac` counts, not `nonGoals`.
export function needsBrowser(plan, config) {
  if (plan?.browser === true) return true;
  const entries = (Array.isArray(config?.verification) ? config.verification : []).filter((v) => v?.browser === true);
  const planned = (plan?.paths || []).filter((p) => typeof p === "string");
  if (entries.some((v) => Array.isArray(v.paths) && planned.some((p) => v.paths.some((g) => pathsOverlap(p, g))))) return true;
  const acs = (Array.isArray(plan?.ac) ? plan.ac : []).filter((a) => typeof a === "string");
  return entries.some((v) => typeof v.command === "string" && v.command.trim() && acs.some((a) => namesCommand(a, v.command)));
}

// Whether the issue's newest plan needs a browser: true or false, or null when the issue has no valid plan to read.
export function issueNeedsBrowser(issue, config) {
  const item = latestPlanItem(issue?.items || [], config);
  const { plan } = item ? extractPlan(item.body, planOptions(config)) : {};
  return plan ? needsBrowser(plan, config) : null;
}

// Whether the plan's work touches UI: it needs a browser, or a planned path overlaps the globs of the `frontend` review domain.
function touchesUi(plan, config) {
  if (needsBrowser(plan, config)) return true;
  const globs = (config?.review?.domains ?? DEFAULT_DOMAINS).filter((d) => d?.name === "frontend").flatMap((d) => d.paths ?? []);
  return (plan?.paths || []).filter((p) => typeof p === "string").some((p) => globs.some((g) => pathsOverlap(p, g)));
}

// Whether the issue's newest plan touches UI: true or false, or null when the issue has no valid plan to read.
export function issueTouchesUi(issue, config) {
  const item = latestPlanItem(issue?.items || [], config);
  const { plan } = item ? extractPlan(item.body, planOptions(config)) : {};
  return plan ? touchesUi(plan, config) : null;
}

// The problems of a plan block (empty when it is valid). opts: { sizes, maxReviewers, criticalPaths }.
export function validatePlan(p, { sizes = DEFAULT_SIZES, maxReviewers = 2, criticalPaths = DEFAULT_CRITICAL_PATHS, issueType = null } = {}) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return ["the plan block is not a JSON object"];
  const errors = [];
  const extra = Object.keys(p).filter((k) => !KEYS.includes(k));
  if (extra.length) errors.push(`unknown keys: ${extra.join(", ")}`);
  if (p.v !== 1) errors.push("v must be 1");
  if (!sizeLabel(p.size, sizes)) errors.push(`size is one of ${sizes.map((s) => s.split(":").pop()).join(", ")}`);
  if (!strings(p.ac, { min: 1 })) errors.push("ac lists the acceptance criteria: at least one non-empty string");
  if (!strings(p.nonGoals)) errors.push("nonGoals is a list of strings (empty when there are none)");
  if (!strings(p.paths, { min: 1 })) errors.push("paths lists the files, folders or globs the change will likely touch: at least one");
  if (p.browser !== undefined && typeof p.browser !== "boolean") errors.push("browser is true or false (true when an acceptance criterion needs screenshots or a real browser)");
  // A split (the largest size) names its children; the engine files them (publisher.mjs), the planner never writes GitHub.
  const checkOk = typeof p.check === "string" && CHECK_FORMAT.test(p.check);
  if (p.check !== undefined && !checkOk) errors.push(CHECK_HELP);
  else if (p.check === undefined && issueType === "Bug") errors.push(`a Bug plan names the check that would have caught it in check: ${CHECK_HELP}`);
  const split = sizeLabel(p.size, sizes) === sizes.at(-1);
  if (!split && p.children !== undefined) errors.push(`children belong to a plan of size ${sizes.at(-1).split(":").pop()} only`);
  if (split) {
    if (!Array.isArray(p.children) || p.children.length < 2) errors.push("children lists the split's issues: at least two {key, title, body, size, dependsOn}");
    else {
      const seen = new Set();
      p.children.forEach((c, i) => {
        const at = `children[${i}]`;
        if (!c || typeof c !== "object" || Array.isArray(c)) return errors.push(`${at} is {key, title, body, size, dependsOn, type?}`);
        if (Object.keys(c).some((k) => !CHILD_KEYS.includes(k))) errors.push(`${at} has only ${CHILD_KEYS.join(", ")}`);
        if (typeof c.key !== "string" || !/^[A-Za-z0-9-]{1,12}$/.test(c.key) || seen.has(c.key)) errors.push(`${at}.key is a short unique id (A, B, ...)`);
        if (typeof c.title !== "string" || !c.title.trim()) errors.push(`${at}.title is required`);
        if (typeof c.body !== "string" || !c.body.trim()) errors.push(`${at}.body holds the child's goal and acceptance criteria`);
        const label = sizeLabel(c.size, sizes);
        if (!label || label === sizes.at(-1)) errors.push(`${at}.size fits one PR: ${sizes.slice(0, -1).map((s) => s.split(":").pop()).join(" or ")}`);
        if (!Array.isArray(c.dependsOn) || c.dependsOn.some((d) => !(Number.isInteger(d) && d > 0) && !seen.has(d))) errors.push(`${at}.dependsOn lists earlier children's keys or open issue numbers (empty for none)`);
        if (c.type !== undefined && (typeof c.type !== "string" || !c.type.trim())) errors.push(`${at}.type is the issue type's name`);
        if (typeof c.key === "string") seen.add(c.key);
      });
    }
  }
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
// issueType: given only when a plan arrives (delivery, publisher); planState passes none, so posted plans stay valid.
export const planOptions = (config, { issueType = null } = {}) => ({ sizes: sizesOf(config), maxReviewers: config?.review?.maxReviewers ?? 2, criticalPaths: config?.review?.criticalPaths ?? DEFAULT_CRITICAL_PATHS, issueType });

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
  const opts = { maintainers: config.maintainers || [], agents: providerNames(config) };
  // A trusted `apm:stage-accepted` comment (the engine's record of a maintainer accepting a merged stage) is new input too.
  const accepted = (after) => items.filter((i) => i.at > after && hasMarker(i.body, "stage-accepted") && isTrustedActor(i.login, i.bot, config)).map((i) => i.at);
  if (!item) {
    const said = [...items.filter((i) => isSignalItem(i, opts) && (i.body || "").trim()).map((i) => i.at), ...accepted("")];
    const bodyEdited = Boolean(
      issue?.lastEditedAt &&
      (!issue.editor || isMaintainer(issue.editor, opts.maintainers) || isTrustedActor(issue.editor, Boolean(issue.editorBot), config)),
    );
    const edited = bodyEdited ? [issue.lastEditedAt] : [];
    const since = [...(issue?.created_at ? [issue.created_at] : []), ...said, ...edited].sort().at(-1) ?? null;
    return { ok: false, state: "missing", reason: `#${issue?.number} has no plan`, since };
  }
  const { plan, errors } = extractPlan(item.body, planOptions(config));
  if (!plan) return { ok: false, state: "invalid", reason: `the plan of #${issue.number} is invalid: ${errors.join("; ")}`, since: item.at };
  const said = [...items.filter((i) => i.at > item.at && isSignalItem(i, opts) && (i.body || "").trim()).map((i) => i.at), ...accepted(item.at)];
  const split = isSplit(plan, config);
  const bodyEdited = Boolean(
    issue.lastEditedAt && issue.lastEditedAt > item.at &&
    (!issue.editor || isMaintainer(issue.editor, opts.maintainers) || (!split && isTrustedActor(issue.editor, Boolean(issue.editorBot), config))),
  );
  const edited = bodyEdited ? [issue.lastEditedAt] : [];
  const newer = [...said, ...edited].sort().at(-1);
  if (newer) return { ok: false, state: "stale", reason: `the issue #${issue.number} changed after its plan (${edited.includes(newer) ? "the body" : "a comment"} at ${newer})`, since: newer };
  const plannedSize = sizeLabel(plan.size, sizesOf(config));
  const labeledSize = issueSize(issue, config);
  if (labeledSize && labeledSize !== plannedSize) {
    const since = issue.updated_at && issue.updated_at > item.at ? issue.updated_at : item.at;
    return { ok: false, state: "stale", reason: `#${issue.number} size label is ${labeledSize}, but its plan is ${plannedSize}`, since };
  }
  return { ok: true, state: "valid", plan, at: item.at, size: plannedSize };
}

// The plan block as the planner writes it, for the skill and tests.
export const planBlock = (plan) => "```" + PLAN_FENCE + "\n" + JSON.stringify(plan) + "\n```";
// A report comment's body as the publisher posts it: both markers lead (the report's, then the phase's). The caller
// has taken any phase marker out of the worker's text.
export const withPhaseMarker = (comment, phase) => comment.replace(/^(<!-- apm:report -->\n)/, `$1${marker(phase)}\n`);
