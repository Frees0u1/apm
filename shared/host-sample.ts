import { z } from "zod";
import { isoTimeSchema } from "./agents-line.ts";

// The host load of the plugin server's machine, for the booth of Agents › Full flow (docs/board.md). The server samples it
// only while a board holds the `hostSample` feed (contracts.ts). A metric the host cannot read is null. Sizes are bytes,
// rates bytes per second. `ioTotal` is the disk rate of a host that gives no separate read and write figures (macOS `iostat`).
const hostMetric = z.number().nonnegative().nullable();
export const hostSampleSchema = z.object({
  at: isoTimeSchema, cpu: hostMetric, memUsed: hostMetric, memTotal: hostMetric, diskFree: hostMetric,
  netIn: hostMetric, netOut: hostMetric, ioRead: hostMetric, ioWrite: hostMetric, ioTotal: hostMetric,
});
export type HostSample = z.infer<typeof hostSampleSchema>;
