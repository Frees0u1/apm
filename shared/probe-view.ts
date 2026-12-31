// The quota recovery probe as the board shows it: which provider a probe holds, and the header line while it does.
// The engine sends `status.kind: "probe"` with `status.probe`. An older engine sends only the detail text.
import type { KitMessageKey } from "./i18n/catalogs/en.mjs";
import type { Values } from "./i18n/render.mjs";
import type { ProviderBlock } from "./panel.ts";

// The detail an engine without the structured probe fact sends while a quota recovery probe holds a provider.
export const PROBE_WAIT_DETAIL = "waiting for the quota recovery probe";

// A recovery probe holds this provider: no pause, the gate says unavailable, and the gate names a probe (by `kind`, or by
// the legacy detail text: an engine from before the probe fact sends it with `kind: "threshold"`).
export const probeHeld = (x: ProviderBlock): boolean =>
  !x.pause && x.status?.available === false && (x.status.kind === "probe" || x.status.detail === PROBE_WAIT_DETAIL);
export const probeOf = (x: ProviderBlock) => (probeHeld(x) ? x.status?.probe ?? null : null);

// The header line of the recovering state: the provider and the probe issue, a permission wait, the usage state, the live runs.
export function recoveringLine(probing: ProviderBlock, runs: number, msg: (key: KitMessageKey, fallback: string, vars?: Values) => string): string {
  const probe = probeOf(probing);
  const issue = probe?.issue != null ? ` #${probe.issue}` : "";
  const name = probe?.provider ?? probing.name;
  return [
    msg("kit.panel.status.header.recovering", `quota recovery check: ${name}${issue}`, { provider: name, issue }),
    probe?.awaiting === "permission" ? msg("kit.panel.status.header.recoveringPermission", "waiting for permission") : null,
    probe?.usage === "below" ? msg("kit.panel.status.header.recoveringBelow", "quota restored, verifying") : msg("kit.panel.status.header.recoveringUnknown", "check in progress"),
    runs > 0 ? msg("kit.panel.status.header.runsActive", `${runs} ${runs === 1 ? "run" : "runs"} active`, { count: runs }) : null,
  ].filter(Boolean).join(" · ");
}
