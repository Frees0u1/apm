// The quota burn rate on the wide toolbar (docs/design.md 9.2a): per provider of the active profile, how fast its quota
// window fills against the time left to reset, as flat labeled text. It reads "no estimate yet" when no provider has a pace,
// and renders nothing while the status loads.
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { useEngineStatus } from "./Apm";
import { burnDesign } from "./burn-design";
import { TABULAR, useUi } from "./kit";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";
import { burnRate, providerSpeeds, speedText, type BurnTone, type CurrentSpeed, type ProviderBurn, type ProviderSpeed } from "../shared/burn-rate.ts";
import { clock } from "../shared/panel.ts";

const TONE = { success: "foregroundMuted", warning: "statusWarning", danger: "statusDanger" } as const;

const label = (r: ProviderBurn, now: number) =>
  `${r.provider} ${r.window}: ${Math.round(r.usedPercent)}% used, ${Math.round(r.projectedPercent)}% projected at reset ${clock(r.resetsAt, now)}`;

// The burn rate of the repository's engine; null while its status loads, [] with no pace.
export function useBurnRows(repo: string): ProviderBurn[] | null {
  const { data } = useEngineStatus(repo);
  const now = useNow();
  return data ? (data.panel ? burnRate(data.panel.providers, now) : []) : null;
}

// ---- DESIGN DRAFT ONLY: the three options for the current speed, chosen with ?burn=a|b|c (client/burn-design.ts). ----
export function useSpeedRows(repo: string): ProviderSpeed[] | null {
  const { data } = useEngineStatus(repo);
  const now = useNow();
  return data ? (data.panel ? providerSpeeds(data.panel.providers, now) : []) : null;
}
const ARROW = { up: "▲", down: "▼", flat: "▬" } as const;
const ratioText = (s: CurrentSpeed) => (s.ratio == null ? "" : s.ratio === Infinity ? "over" : `${s.ratio.toFixed(1)}×`);
const speedLabel = (r: ProviderSpeed, now: number) =>
  r.speed
    ? `${r.provider} ${r.window}: ${speedText(r.speed.perMin)} percent per minute${r.speed.redline == null ? "" : `, red line ${speedText(r.speed.redline)}`}; ${Math.round(r.usedPercent ?? 0)}% used${r.projectedPercent == null ? "" : `, ${Math.round(r.projectedPercent)}% projected at reset ${clock(r.resetsAt!, now)}`}`
    : `${r.provider} ${r.window}: no speed yet`;

function Bar({ speed, width }: { speed: CurrentSpeed | null; width: number }) {
  const { c } = useUi();
  const cap = 2;
  const fill = speed?.ratio == null ? 0 : Math.min(speed.ratio, cap) / cap;
  const col = speed?.band ? c[TONE[speed.band]] : c.foregroundMuted;
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width, height: 6, borderRadius: radius.pill, backgroundColor: c.surface2, justifyContent: "center" }}>
      <View style={{ width: fill * width, height: 6, borderRadius: radius.pill, backgroundColor: speed?.band === "success" ? c.statusSuccess : col }} />
      <View style={{ position: "absolute", left: (width * 1) / cap - 1, top: -2, width: 2, height: 10, backgroundColor: c.statusDanger }} />
    </View>
  );
}

function Gauge({ speed, size }: { speed: CurrentSpeed | null; size: number }) {
  const { c } = useUi();
  const r = size / 2 - 8, cx = size / 2, cy = size / 2 + 4, cap = 2;
  const pt = (t: number, rr = r) => [cx - rr * Math.cos((t * Math.PI) / 180), cy - rr * Math.sin((t * Math.PI) / 180)].map((v) => v.toFixed(1));
  const arc = (a: number, b: number, col: string) => `<path d="M${pt(a).join(" ")} A${r} ${r} 0 0 1 ${pt(b).join(" ")}" stroke="${col}" stroke-width="8" fill="none" stroke-linecap="butt"/>`;
  const at = (ratio: number) => (Math.min(ratio, cap) / cap) * 180;
  const ratio = speed?.ratio ?? null;
  const needle = ratio == null ? "" : `<line x1="${cx}" y1="${cy}" x2="${pt(at(ratio), r - 6).join('" y2="')}" stroke="${c.foreground}" stroke-width="2.5" stroke-linecap="round"/><circle cx="${cx}" cy="${cy}" r="4" fill="${c.foreground}"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size / 2 + 12}" viewBox="0 0 ${size} ${size / 2 + 12}">${ratio == null ? arc(0, 180, c.surface2) : arc(0, at(0.7), c.statusSuccess) + arc(at(0.7), at(1), c.statusWarning) + arc(at(1), 180, c.statusDanger)}${needle}</svg>`;
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: size, height: size / 2 + 12 }}>
      <Icon icon={{ svg }} size={size} />
    </View>
  );
}

// One provider's speed in the Providers block of the APM tab.
export function SpeedBlock({ row }: { row: ProviderSpeed }) {
  const { c } = useUi();
  const now = useNow();
  const s = row.speed;
  const muted = { fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR };
  const col = s?.band ? c[TONE[s.band]] : c.foregroundMuted;
  const figure = s ? `${speedText(s.perMin)} %/min` : "no speed yet";
  const line = s?.redline == null ? "" : `red line ${speedText(s.redline)} %/min`;
  if (burnDesign === "c") {
    return (
      <View accessible accessibilityLabel={speedLabel(row, now)} style={{ alignItems: "center", gap: space[1], padding: space[2], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, width: 180 }}>
        <Gauge speed={s} size={150} />
        <Text style={{ fontSize: type.heading.fontSize, fontWeight: "600", color: col, fontVariant: TABULAR }}>{s ? speedText(s.perMin) : "–"}<Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}> %/min {s ? ARROW[s.trend] : ""}</Text></Text>
        <Text style={muted}>{row.window}{s?.ratio != null ? ` · ${ratioText(s)} the red line` : ""}</Text>
        {line ? <Text style={muted}>{line}</Text> : s ? null : <Text style={muted}>no figure</Text>}
      </View>
    );
  }
  if (burnDesign === "b") {
    return (
      <View accessible accessibilityLabel={speedLabel(row, now)} style={{ gap: space[1], minWidth: 220, flexGrow: 1 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space[2] }}>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground }}>{row.window}</Text>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: col, fontVariant: TABULAR }}>{figure}</Text>
        </View>
        <Bar speed={s} width={220} />
        <Text style={muted}>{line || (s ? "no red line (reset unknown)" : "no figure")}</Text>
      </View>
    );
  }
  return (
    <View accessible accessibilityLabel={speedLabel(row, now)} style={{ flexDirection: "row", alignItems: "baseline", gap: space[2], flexWrap: "wrap" }}>
      <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{row.window}</Text>
      <Text style={{ fontSize: type.section.fontSize, fontWeight: "600", color: col, fontVariant: TABULAR }}>{s ? speedText(s.perMin) : "–"}<Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}> %/min {s ? ARROW[s.trend] : ""}</Text></Text>
      <Text style={muted}>{line || (s ? "" : "no figure")}</Text>
    </View>
  );
}

function SpeedText({ repo }: { repo: string }) {
  const { c } = useUi();
  const rows = useSpeedRows(repo);
  const now = useNow();
  if (rows === null) return null;
  const meta = { fontSize: type.meta.fontSize, fontWeight: "500" as const, color: c.foregroundMuted };
  if (!rows.length) return <Text accessibilityLabel="Quota burn rate: no estimate yet" style={meta}>Quota no estimate yet</Text>;
  return (
    <View accessible accessibilityLabel={`Quota burn rate: ${rows.map((r) => speedLabel(r, now)).join("; ")}`} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <Text style={meta}>Quota</Text>
      {rows.map((r) => {
        const s = r.speed;
        const col = s?.band ? c[TONE[s.band]] : c.foregroundMuted;
        const num = { fontSize: type.meta.fontSize, fontWeight: "600" as const, color: col, fontVariant: TABULAR };
        return (
          <View key={r.provider} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
            <Text numberOfLines={1} style={meta}>{r.provider}</Text>
            {burnDesign === "b" ? <Bar speed={s} width={40} /> : null}
            <Text numberOfLines={1} style={num}>{s ? `${speedText(s.perMin)} %/min` : "–"}</Text>
            {burnDesign === "a" && s ? <Text style={{ fontSize: type.meta.fontSize, color: col }}>{ARROW[s.trend]}</Text> : null}
            {burnDesign === "c" && s && s.ratio != null ? <Text style={meta}>{ratioText(s)}</Text> : null}
          </View>
        );
      })}
    </View>
  );
}

export function BurnRateText({ repo }: { repo: string }) {
  return <SpeedText repo={repo} />;
}
export function BurnRateTextOld({ repo }: { repo: string }) {
  const { c } = useUi();
  const rows = useBurnRows(repo);
  const now = useNow();
  if (rows === null) return null;
  const tone = (t: BurnTone) => c[TONE[t]];
  const meta = { fontSize: type.meta.fontSize, fontWeight: "500" as const, color: c.foregroundMuted };
  if (!rows.length) {
    return <Text accessibilityLabel="Quota burn rate: no estimate yet" style={meta}>Quota no estimate yet</Text>;
  }
  return (
    <View accessible accessibilityLabel={`Quota burn rate: ${rows.map((r) => label(r, now)).join("; ")}`} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
      <Text style={meta}>Quota</Text>
      {rows.map((r) => (
        <View key={r.provider} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
          <Text numberOfLines={1} style={meta}>{r.provider} {r.window}</Text>
          <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: tone(r.band), fontVariant: TABULAR }}>{Math.round(r.projectedPercent)}%</Text>
        </View>
      ))}
    </View>
  );
}
