import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { followUpId } from "./follow-up-panel.ts";
import { followUpReportSchema } from "./follow-up-report.ts";

// The stored reports of one follow-up, read on demand: a compact `apm.for-you` event carries only the latest one.
export const followUpReports = defineRpc({
  name: "apm.follow-up.reports",
  input: z.object({ repo: z.string(), id: followUpId }),
  output: z.object({ reports: z.array(followUpReportSchema) }),
});
