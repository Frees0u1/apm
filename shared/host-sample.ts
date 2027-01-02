import { z } from "zod";
import { isoTimeSchema } from "./agents-line.ts";

// The host load of the plugin server's machine, for the booth of Agents › Full flow (docs/board.md). The server samples it
// only while a board holds the `hostSample` feed (contracts.ts). A metric the host cannot read is null. `cpu` is the busy
// percent; `memUsed`, `memTotal` and `diskFree` (the volume of the checkout) are bytes.
const hostMetric = z.number().nonnegative().nullable();
export const hostSampleSchema = z.object({ at: isoTimeSchema, cpu: hostMetric, memUsed: hostMetric, memTotal: hostMetric, diskFree: hostMetric });
export type HostSample = z.infer<typeof hostSampleSchema>;
