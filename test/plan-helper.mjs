// A trusted planner plan for test issues: the plan gate (admit) starts no implementer on an issue without one.
import { planBlock } from "../workflow/lib/plan.mjs";

export const PLAN = { v: 1, size: "S", ac: ["AC-1 it works"], nonGoals: [], paths: ["src/x.mjs"], review: { reviewers: [], why: "a small change" } };
export const planText = (plan = PLAN) => `Plan for the issue.\n\nAcceptance criteria\n- [ ] AC-1 it works\n\n${planBlock(plan)}\n`;
// The plan comment as the publisher posts it, by a maintainer (alice in the tests) long before the test's clock.
export const planItem = ({ at = "2026-01-01T00:00:00Z", login = "alice", bot = false, plan = PLAN } = {}) => ({ body: `<!-- apm:report -->\n<!-- apm:plan -->\n${planText(plan)}`, at, login, bot });
// The issue with a plan comment first among its items.
export const planned = (issue, opts) => ({ ...issue, items: [planItem(opts), ...(issue.items || [])] });
