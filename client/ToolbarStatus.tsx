// The status cluster of the toolbar's title row: live updates, quota burn rate and the APM engine (docs/design.md 2.1).
// Wide: flat labeled text for the two passive statuses and an outlined engine button. Compact: one button with a word
// that opens a Status sheet naming all three. With one repository the engine shows here, not in its lane header; several
// keep a chip in each lane header, so the sheet then has the Live updates row only.
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, useWindowDimensions, View } from "react-native";
import { EngineChip, useEngineStatus } from "./Apm";
import { BurnRateText, useBurnRows } from "./BurnRate";
import { ApmBrandMark } from "./brand";
import { Press, Sheet, useUi } from "./kit";
import { useEngineWaits } from "./RepoEngines";
import { useRequests } from "./Requests";
import { optical, radius, space, type } from "./tokens";
import { useNow } from "./useNow";
import { engineStatusItem, liveStatus, quotaStatus, worstStatus, type StatusItem, type StatusLevel } from "../shared/toolbar-status.ts";

type Props = { live: boolean; liveFailed?: boolean; one: string | null; onOpenApm(repo: string): void; onOpenNeeds?(): void };

export function ToolbarStatus(p: Props) {
  const { compact } = useUi();
  if (compact) return <CompactStatus {...p} />;
  const live = liveStatus(p.live, !!p.liveFailed);
  return (
    <>
      <FlatText text={`${live.name} ${live.state === "On" ? "on" : live.state.toLowerCase()}`} label={`${live.name}: ${live.state}`} />
      {p.one ? <BurnRateText repo={p.one} /> : null}
      {p.one ? <EngineChip repo={p.one} onOpen={() => p.onOpenApm(p.one!)} onOpenNeeds={p.onOpenNeeds} /> : null}
    </>
  );
}

function FlatText({ text, label }: { text: string; label: string }) {
  const { c } = useUi();
  return <Text accessibilityLabel={label} numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{text}</Text>;
}

// The two hooks of the engine's data exist only with a repository, so the one-repository case is its own component.
function CompactStatus(p: Props) {
  return p.one ? <CompactOne {...p} one={p.one} /> : <CompactSheet items={[liveStatus(p.live, !!p.liveFailed)]} />;
}

function CompactOne(p: Props & { one: string }) {
  const { data, state } = useEngineStatus(p.one);
  const rows = useBurnRows(p.one);
  const now = useNow();
  const waits = useEngineWaits(p.one, data);
  const engine = engineStatusItem(data, state.status === "error", now);
  const needs = waits > 0 && !!p.onOpenNeeds;
  const items = [engine, quotaStatus(rows), liveStatus(p.live, !!p.liveFailed)];
  const open = needs ? p.onOpenNeeds! : () => p.onOpenApm(p.one);
  return <CompactSheet items={items} onEngine={open} engineHint={needs ? "Open what waits on you in Reviews" : "Open the APM panel"} />;
}

const levelColor = (c: ReturnType<typeof useUi>["c"], level: StatusLevel) =>
  level === "danger" ? c.statusDanger : level === "warn" ? c.statusWarning : level === "ok" ? c.statusSuccess : c.foregroundMuted;

function CompactSheet({ items, onEngine, engineHint }: { items: StatusItem[]; onEngine?(): void; engineHint?: string }) {
  const { c } = useUi();
  const [open, setOpen] = useState(false);
  const worst = worstStatus(items);
  const tone = worst.level === "ok" ? c.foreground : levelColor(c, worst.level);
  return (
    <>
      <Press accessibilityRole="button" accessibilityLabel={`${worst.word}. Open the status of live updates, quota and the APM engine`} onPress={() => setOpen(true)} hitSlop={6}
        style={{ minHeight: 44, minWidth: 44, justifyContent: "center" }}>
        <View style={{ height: 32, paddingHorizontal: space[2], borderRadius: radius.pill, borderWidth: 1, borderColor: worst.level === "danger" ? c.statusDanger : c.border, backgroundColor: c.surface0, flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
          <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: tone }}>{worst.word}</Text>
          <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
        </View>
      </Press>
      <Sheet title="Status" open={open} onOpenChange={setOpen} contentContainerStyle={{ padding: space[4], gap: space[2] }}>
        {items.map((i) => (
          <StatusRow key={i.key} item={i} onPress={i.key === "engine" && onEngine ? () => { setOpen(false); onEngine(); } : undefined} hint={engineHint} />
        ))}
      </Sheet>
    </>
  );
}

function StatusRow({ item, onPress, hint }: { item: StatusItem; onPress?(): void; hint?: string }) {
  const { c } = useUi();
  const body = (
    <>
      <View style={{ flex: 1, gap: space[1] }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <View style={{ width: 8, height: 8, borderRadius: radius.control - optical, backgroundColor: levelColor(c, item.level) }} />
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{item.name}</Text>
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: item.level === "ok" || item.level === "muted" ? c.foregroundMuted : levelColor(c, item.level) }}>{item.state}</Text>
        </View>
        <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{item.detail}</Text>
      </View>
      {onPress ? <Icon name="ChevronRight" size={16} color={c.foregroundMuted} /> : null}
    </>
  );
  const box = { minHeight: 44, flexDirection: "row", alignItems: "center", gap: space[2], padding: space[3], borderRadius: radius.card, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 } as const;
  if (!onPress) return <View accessible accessibilityLabel={`${item.name}: ${item.state}. ${item.detail}`} style={box}>{body}</View>;
  return (
    <Press accessibilityRole="button" accessibilityLabel={`${item.name}: ${item.state}. ${hint ?? ""}`} onPress={onPress} style={(st) => ({ ...box, backgroundColor: st.hovered || st.pressed ? c.surface2 : c.surface1 })}>
      {body}
    </Press>
  );
}

// The brand mark and the repository in the title row. On a phone a failed request adds a worded pill beside the Status button:
// the brand mark then gives its room to the name, and under 360 px the name is shown without its owner (its accessible name keeps both).
export function RepoTitle({ repos }: { repos: string[] }) {
  const { c, compact } = useUi();
  const { width } = useWindowDimensions();
  const failed = !!useRequests()?.rows.some((r) => r.status === "failed");
  const crowded = compact && failed;
  const one = repos.length === 1 ? repos[0] : null;
  const title = { fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground } as const;
  return (
    <>
      {crowded ? null : <ApmBrandMark size={compact ? 26 : 28} />}
      {one ? (
        <Text numberOfLines={1} accessibilityLabel={one} style={{ flexShrink: 1, ...title }}>{crowded && width < 360 ? one.split("/").pop() : one}</Text>
      ) : repos.length > 1 ? (
        <Text accessibilityLabel={repos.join(", ")} style={title}>{repos.length} repos</Text>
      ) : null}
    </>
  );
}
