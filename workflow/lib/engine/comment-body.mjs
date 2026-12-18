// The comment body a report is published as (shared by collection, which checks it for private information, and the
// publisher, which posts it, so both look at exactly the same text).
import { replaceBlock, reportComment, stripReportLinks } from "../report.mjs";
import { PLAN_FENCE, withPhaseMarker } from "../plan.mjs";
import { PHASES } from "../../../shared/markers.mjs";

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

// The worker's text without any phase marker in its leading run: a session that still holds old skill text can start
// with a different phase marker than its report's status, and the last phase marker wins, so the engine's must be alone.
const PHASE_LINE = new RegExp(`^[ \\t]*<!-- apm:(?:${PHASES.join("|")}) -->[ \\t]*\\n`);
const withoutPhaseMarkers = (text) => {
  let rest = String(text).trimStart();
  while (PHASE_LINE.test(rest)) rest = rest.replace(PHASE_LINE, "").trimStart();
  return rest;
};

export function commentBody(text, report) {
  const phase = phaseOfReport(report);
  const isPlan = phase === "plan";
  const clean = stripReportLinks(report);
  const body = phase
    ? withPhaseMarker(reportComment(replaceBlock(withoutPhaseMarkers(text), clean)), phase)
    : reportComment(replaceBlock(text, clean));
  if (body.length <= COMMENT_MAX) return body;
  let i = body.lastIndexOf("```apm-report");
  const plan = isPlan ? body.lastIndexOf("```" + PLAN_FENCE) : -1;
  if (plan >= 0 && plan < i) i = plan;
  const block = body.slice(i);
  const note = "\n\n… (details trimmed to fit one comment)\n\n";
  return body.slice(0, Math.max(0, COMMENT_MAX - block.length - note.length)) + note + block;
}
