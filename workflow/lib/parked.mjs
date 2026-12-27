// The parked-epic rule: an open epic (label Epic) that also has Epic:Parked stops new work on its marked items and on
// their marked split children. One lookup serves the engine's admission, planning and promotion, `apm-flow pool` and
// `promote`, and the status view. Releasing is removing the label: nothing is stored.
import { labelNames } from "../../shared/queue-order.mjs";
import { filedChildren } from "./child-marks.mjs";

export const PARKED_LABEL = "Epic:Parked";
const EPIC = "Epic";

// { issue number -> number of the parked epic } over the open issues given, items at both levels. An item that is
// closed (not in `issues`) is left out. The first parked epic (lowest number) names an issue listed under two.
export function parkedWork(issues) {
  const byNumber = new Map((issues || []).map((i) => [i.number, i]));
  const out = new Map();
  const epics = (issues || []).filter((i) => labelNames(i).includes(EPIC) && labelNames(i).includes(PARKED_LABEL)).sort((a, b) => a.number - b.number);
  for (const epic of epics) {
    for (const n of Object.values(filedChildren(epic.body))) {
      const item = byNumber.get(n);
      if (!item) continue;
      if (!out.has(n)) out.set(n, epic.number);
      for (const c of Object.values(filedChildren(item.body))) if (byNumber.has(c) && !out.has(c)) out.set(c, epic.number);
    }
  }
  return out;
}

// The reason text for a parked issue, or null.
export const parkedReason = (parked, number) => (parked?.has(number) ? `parked epic #${parked.get(number)}` : null);
