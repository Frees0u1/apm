import { z } from "zod";

// The rich sidebar (docs/board.md "Sidebar"): the board repositories' panels, totalled. dayStart: the start of the report day (epoch ms), from
// the report time zone (the host zone by default); the client sends it, and the server echoes it in each event so the client can drop
// an event of an earlier cutoff. An older server leaves it out. The subscription is `sidebarSummary` in contracts.ts.
export const sidebarSummarySchema = z.object({
  dayStart: z.number().optional(),
  repos: z.number(),
  engine: z.object({ running: z.number(), stopped: z.number(), error: z.number() }),
  // Repositories per supervisor mode; offline: the mode needs its agent now and none is online.
  supervisor: z.object({ idle: z.number(), copilot: z.number(), autopilot: z.number(), offline: z.number() }),
  needsYou: z.number(), inFlight: z.number(),
  byRepo: z.array(z.object({ repo: z.string(), needsYou: z.number(), inFlight: z.number() })),
  running: z.number(), todayOpened: z.number(), todayMerged: z.number(),
  errors: z.array(z.object({ repo: z.string(), message: z.string() })),
});
export type SidebarSummary = z.infer<typeof sidebarSummarySchema>;
