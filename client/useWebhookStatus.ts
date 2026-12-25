import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { webhookStatus } from "../shared/contracts";
import { timeRpc } from "./useTabTiming";

// Agents (the live marker) and APM (Recent activity) wait for the status (client/tab-timings.ts).
const VIEWS: readonly string[] = ["agents", "apm"];

// The one read of the webhook listener's status: the Live updates row and flow, Recent activity and the Agents live
// marker all share this query and this interval. Saving the Live updates flow invalidates it at once.
export const WEBHOOK_STATUS_KEY = ["apm", "webhook-status"] as const;
const WEBHOOK_STATUS_MS = 10_000;

export function useWebhookStatus() {
  const read = useRpc(webhookStatus);
  return useQuery({ queryKey: WEBHOOK_STATUS_KEY, queryFn: () => timeRpc(webhookStatus, () => read({}), VIEWS), refetchInterval: WEBHOOK_STATUS_MS });
}
