// The comment body a report is published as (shared by collection, which checks it for private information, and the
// publisher, which posts it, so both look at exactly the same text).
import { replaceBlock, reportComment, stripReportLinks } from "../report.mjs";
import { PLAN_FENCE, withPhaseMarker } from "../plan.mjs";
import { marker } from "../protocol.mjs";

// A GitHub comment holds at most 65,536 characters; longer details are trimmed, the block always stays.
export const COMMENT_MAX = 65_000;

// The comment body: marker, details, then the block holding `report` (the validated report with its run id); details
// trimmed so the whole fits in one comment. A planner's plan is the comment's plan: it gets the plan marker, and its
// ```apm-plan block is kept whole when the details are trimmed. An implementer's design-review and awaiting-approval
// reports get their phase marker the same way (workers do not post it themselves).
const phaseOfReport = (report) => {
  if (report.role === "planner" && report.status === "planned") return "plan";
  if (report.role === "implementer" && ["design-review", "awaiting-approval"].includes(report.status)) return report.status;
  return null;
};

export function commentBody(text, report) {
  const phase = phaseOfReport(report);
  const isPlan = phase === "plan";
  const clean = stripReportLinks(report);
  const body = phase
    ? withPhaseMarker(reportComment(replaceBlock(String(text).replace(new RegExp(`^\\s*${marker(phase)}[ \\t]*\\n`), ""), clean)), phase)
    : reportComment(replaceBlock(text, clean));
  if (body.length <= COMMENT_MAX) return body;
  let i = body.lastIndexOf("```apm-report");
  const plan = isPlan ? body.lastIndexOf("```" + PLAN_FENCE) : -1;
  if (plan >= 0 && plan < i) i = plan;
  const block = body.slice(i);
  const note = "\n\n… (details trimmed to fit one comment)\n\n";
  return body.slice(0, Math.max(0, COMMENT_MAX - block.length - note.length)) + note + block;
}
