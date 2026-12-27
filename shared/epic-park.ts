// The epic dispatch switch on a Tasks card: the RPC, the label it reads and what the control offers.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

// Label of a parked epic: no new work starts on its items (workflow/lib/parked.mjs PARKED_LABEL).
export const EPIC_PARKED_LABEL = "Epic:Parked";

// Park or release an epic through `apm-flow epic park|release <n> --json` (maintainers only).
// changed is false when the epic already had the value.
export const epicPark = defineRpc({
  name: "apm.epic.park",
  input: z.object({ repo: z.string(), number: z.number().int().positive(), parked: z.boolean() }),
  output: z.object({ issue: z.number(), parked: z.boolean(), changed: z.boolean() }),
});

// What the switch offers: inert on a read-only preview card (it shows the value and offers no write), disabled while a
// write for the epic is pending, else enabled.
export function epicSwitchMode(readOnly: boolean, parking: boolean): "inert" | "disabled" | "enabled" {
  if (readOnly) return "inert";
  return parking ? "disabled" : "enabled";
}
