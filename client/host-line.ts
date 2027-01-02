// The host-load line of the booth in Agents › Full flow (docs/board.md): the plugin server's sample (`apm.host.sample`) as
// short label and value pairs. A metric that the host cannot read is null in the sample and has no pair here.
import type { HostSample } from "../shared/contracts.ts";
import type { MessageKey, Translate } from "./i18n";

export type HostItem = { key: "cpu" | "mem" | "disk" | "net" | "io"; label: string; value: string };

const MB = 1e6;
const GB = 1e9;
// A rate in MB/s: one decimal below 10, none above.
const rate = (bytes: number) => { const v = bytes / MB; return v < 10 ? v.toFixed(1) : String(Math.round(v)); };
// A size: GB with one decimal below 100, none above; MB below 1 GB.
const size = (bytes: number) => {
  if (bytes < GB) return `${Math.round(bytes / MB)} MB`; // eslint-disable-line apm/no-ui-literal -- SI unit symbol, the same in every language
  const v = bytes / GB;
  return `${v < 100 ? v.toFixed(1) : Math.round(v)} GB`; // eslint-disable-line apm/no-ui-literal -- SI unit symbol, the same in every language
};
const pct = (v: number) => `${Math.round(Math.min(100, Math.max(0, v)))}%`;
const both = (a: number | null, b: number | null): a is number => a !== null && b !== null;

export function hostItems(s: HostSample | null, t: Translate): HostItem[] {
  if (!s) return [];
  const out: HostItem[] = [];
  const add = (key: HostItem["key"], value: string) => out.push({ key, label: t(`agents.booth.host.${key}` as MessageKey), value });
  if (s.cpu !== null) add("cpu", pct(s.cpu));
  if (both(s.memUsed, s.memTotal) && s.memTotal! > 0) add("mem", pct((s.memUsed / s.memTotal!) * 100));
  if (s.diskFree !== null) add("disk", t("agents.booth.host.diskFree", { size: size(s.diskFree) }));
  if (both(s.netIn, s.netOut)) add("net", t("agents.booth.host.netValue", { rx: rate(s.netIn), tx: rate(s.netOut!) }));
  if (both(s.ioRead, s.ioWrite)) add("io", t("agents.booth.host.ioValue", { read: rate(s.ioRead), write: rate(s.ioWrite!) }));
  else if (s.ioTotal !== null) add("io", t("agents.booth.host.ioTotal", { total: rate(s.ioTotal) }));
  return out;
}
