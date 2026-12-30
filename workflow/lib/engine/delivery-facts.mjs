// The facts of one merged delivery that its issue shows: origin, size and domain. Pure: it reads only the issue object
// that the merge cleanup already read (REST shape: user.type, title, body, labels). It returns short values only, never
// the title, the body or a login. A value with no facts is "unknown". Rules: workflow/spec/report.md (Delivery snapshot).
import { PROVIDER_IDS } from "../providers/index.mjs";
import { issueSize } from "../plan.mjs";
import { markerOf } from "../../../shared/intake.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";

const UNKNOWN = "unknown";
const suffix = (name) => name.split(":").pop();

// `generated`: a bot author, the request marker, or a title that starts with `[<provider id>] `.
// `human`: a person as author and no agent signal. `unknown`: no issue.
export function originOf(issue) {
  if (!issue || typeof issue !== "object") return UNKNOWN;
  const title = typeof issue.title === "string" ? issue.title.toLowerCase() : "";
  const agentTitle = PROVIDER_IDS.some((id) => title.startsWith(`[${id.toLowerCase()}] `));
  if (issue.user?.type === "Bot" || markerOf(typeof issue.body === "string" ? issue.body : "") != null || agentTitle) return "generated";
  return issue.user?.type === "User" ? "human" : UNKNOWN;
}

// The priority text of an issue for the Recently merged row ("P1" from "Priority:P1"), by the repository's labels of the
// group `priority`, highest first. Null without one.
export function priorityOf(issue, config) {
  if (!issue || typeof issue !== "object") return null;
  const has = new Set(labelNames(issue));
  const hit = (config?.labels ?? []).find((l) => l.group === "priority" && has.has(l.name));
  return hit ? suffix(hit.name) : null;
}

export function deliveryFacts(issue, config) {
  if (!issue || typeof issue !== "object") return { origin: UNKNOWN, size: UNKNOWN, domain: UNKNOWN };
  const size = issueSize(issue, config);
  const areas = new Set((config?.labels ?? []).filter((l) => l.group === "area").map((l) => l.name));
  const mine = labelNames(issue).filter((n) => areas.has(n));
  return { origin: originOf(issue), size: size ? suffix(size) : UNKNOWN, domain: mine.length === 1 ? suffix(mine[0]) : UNKNOWN };
}
