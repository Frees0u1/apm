// The comment body a report is published as (shared by collection, which checks it for private information, and the
// publisher, which posts it, so both look at exactly the same text).
import { replaceBlock, reportComment, stripReportLinks } from "../report.mjs";
import { PLAN_FENCE, withPlanMarker } from "../plan.mjs";

// A GitHub comment holds at most 65,536 characters; longer details are trimmed, the block always stays.
export const COMMENT_MAX = 65_000;

// The comment body: marker, details, then the block holding `report` (the validated report with its run id); details
// trimmed so the whole fits in one comment. A planner's plan is the comment's plan: it gets the plan marker, and its
// ```apm-plan block is kept whole when the details are trimmed.
export function commentBody(text, report) {
  const isPlan = report.role === "planner" && report.status === "planned";
  const clean = stripReportLinks(report);
  const body = isPlan ? withPlanMarker(reportComment(replaceBlock(String(text).replace(/^\s*<!-- apm:plan -->[ \t]*\n/, ""), clean))) : reportComment(replaceBlock(text, clean));
  if (body.length <= COMMENT_MAX) return body;
  let i = body.lastIndexOf("```apm-report");
  const plan = isPlan ? body.lastIndexOf("```" + PLAN_FENCE) : -1;
  if (plan >= 0 && plan < i) i = plan;
  const block = body.slice(i);
  const note = "\n\n… (details trimmed to fit one comment)\n\n";
  return body.slice(0, Math.max(0, COMMENT_MAX - block.length - note.length)) + note + block;
}
