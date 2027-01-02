// The host-load gauges of the booth in Agents › Full flow (docs/board.md): the plugin server's sample (`apm.host.sample`)
// as an icon and a number per metric. The words are for screen readers only (`label`). A metric that the host cannot read
// is null in the sample and has no gauge here.
import type { HostSample } from "../shared/contracts.ts";
import type { Translate } from "./i18n";

type HostItem = { key: "cpu" | "mem" | "disk"; icon: "Cpu" | "MemoryStick" | "HardDrive"; value: string; label: string };

const MB = 1e6;
const GB = 1e9;
// A size: GB with one decimal below 100 and none from 100 (it rounds first, so 99.96 is "100"); MB below 1 GB.
const size = (bytes: number, t: Translate) => {
  if (bytes < GB) return t("agents.booth.host.mb", { n: Math.round(bytes / MB) });
  const r = Math.round((bytes / GB) * 10) / 10;
  return t("agents.booth.host.gb", { n: r < 100 ? r.toFixed(1) : String(Math.round(r)) });
};
const pct = (v: number) => `${Math.round(Math.min(100, Math.max(0, v)))}%`;

export function hostItems(s: HostSample | null, t: Translate): HostItem[] {
  if (!s) return [];
  const out: HostItem[] = [];
  if (s.cpu !== null) {
    const value = pct(s.cpu);
    out.push({ key: "cpu", icon: "Cpu", value, label: t("agents.booth.host.cpu", { value }) });
  }
  if (s.memUsed !== null && s.memTotal !== null && s.memTotal > 0) {
    const value = pct((s.memUsed / s.memTotal) * 100);
    out.push({ key: "mem", icon: "MemoryStick", value, label: t("agents.booth.host.mem", { value }) });
  }
  if (s.diskFree !== null) {
    const value = size(s.diskFree, t);
    out.push({ key: "disk", icon: "HardDrive", value, label: t("agents.booth.host.disk", { value }) });
  }
  return out;
}
