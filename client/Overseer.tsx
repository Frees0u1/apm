// Each repository's overseer on the boards (docs/design.md section 7): the chip in a lane header and its sheet.
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { apmView, overseerItems, overseers, type Overseer, type OverseerState } from "../shared/contracts";
import { age } from "./format";
import { IconButton, InlineError, MONO, open, Sheet, TABULAR, useUi, type C, type PressState } from "./kit";

const REFRESH_MS = 60_000;

// One word per state, its icon and color. The word always shows, so color is never the only signal (1.1).
export const OVERSEER: Record<OverseerState, { icon: string; word: string; color: keyof Pick<C, "statusSuccess" | "statusWarning" | "foregroundMuted"> }> = {
  running: { icon: "Activity", word: "Running", color: "statusSuccess" },
  scheduled: { icon: "Clock", word: "Scheduled", color: "foregroundMuted" },
  paused: { icon: "CirclePause", word: "Paused", color: "statusWarning" },
  stopped: { icon: "CircleStop", word: "Stopped", color: "foregroundMuted" },
  off: { icon: "PowerOff", word: "Off", color: "foregroundMuted" },
  unknown: { icon: "CircleHelp", word: "Not on this host", color: "foregroundMuted" },
};

export function useOverseers(enabled = true) {
  const list = useRpc(overseers);
  return useQuery({ queryKey: ["apm", "overseers"], queryFn: () => list({}), refetchInterval: REFRESH_MS, enabled });
}

const same = (a: string[], b: string[]) => [...a].sort().join("\0") === [...b].sort().join("\0");

// Collapsed lanes, kept in their own settings document (apm-view), so the Settings form never conflicts with them.
// The toggle shows at once (want) and one save at a time writes the latest choice; a save that lost a race reloads
// and writes again with the new revision, up to 3 times. If the host cannot read or save the store, the choice holds
// for the session.
export function useCollapsed() {
  const store = useSettings(apmView);
  const saved = store.status === "ready" ? store.values.collapsed : null;
  const [want, setWant] = useState<string[] | null>(null);
  const [settled, setSettled] = useState(0); // bumped when a save ends, to look again
  const busy = useRef(false);
  const tries = useRef(0);
  const revision = store.status === "ready" ? store.revision : null;
  useEffect(() => {
    if (!want || store.status !== "ready" || busy.current) return;
    if (same(want, store.values.collapsed)) { setWant(null); return; }
    if (tries.current >= 3) return;
    busy.current = true;
    tries.current += 1;
    void store.save({ collapsed: want }, store.revision)
      .then((ok) => (ok ? undefined : store.reload()))
      .catch(() => undefined)
      .finally(() => { busy.current = false; setSettled((n) => n + 1); });
  }, [want, revision, settled]); // eslint-disable-line react-hooks/exhaustive-deps -- store is read fresh each render
  const collapsed = want ?? saved ?? [];
  const toggle = (repo: string) => {
    tries.current = 0;
    setWant((cur) => {
      const base = cur ?? saved ?? [];
      return base.includes(repo) ? base.filter((r) => r !== repo) : [...base, repo];
    });
  };
  return { isCollapsed: (repo: string) => collapsed.includes(repo), toggle };
}

// The chip: [icon] State · detail | N dispatched. compact drops the detail word; the sheet has it.
export function OverseerChip({ repo, data, loading, failed, onOpen }: { repo: string; data?: Overseer; loading: boolean; failed: boolean; onOpen(): void }) {
  const { c, compact, touch } = useUi();
  const height = compact ? 32 : 28;
  // A failed read says so even when an older status is cached, so a stale Running never stays on screen.
  if (!data || failed) {
    if (loading) return <View accessibilityLabel={`Loading the overseer status of ${repo}`} aria-busy style={{ width: 150, height, borderRadius: 6, backgroundColor: c.surface2 }} />;
    return (
      <View accessibilityLabel={`Overseer status of ${repo} unavailable`} style={{ height, paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Icon name="AlertCircle" size={14} color={c.foregroundMuted} />
        <Text style={{ fontSize: 12, fontWeight: "600", color: c.foregroundMuted }}>{failed ? "Status unavailable" : "–"}</Text>
      </View>
    );
  }
  const s = OVERSEER[data.state];
  const n = data.dispatched.length;
  const detail = compact ? null : data.detail;
  return (
    <Pressable accessibilityRole="button" onPress={onOpen} hitSlop={touch ? 8 : 2}
      accessibilityLabel={`Overseer of ${repo}: ${s.word}${data.detail ? `, ${data.detail}` : ""}, ${n} dispatched. Open details`}
      style={(st) => ({
        height, paddingHorizontal: 8, borderRadius: 6, borderWidth: 1, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: 6,
        backgroundColor: (st as PressState).hovered || st.pressed ? c.surface2 : c.surface0, opacity: st.pressed ? 0.85 : 1,
      })}>
      <Icon name={s.icon} size={14} color={c[s.color]} />
      <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: "600", color: c[s.color] }}>{s.word}</Text>
      {detail ? <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{detail}</Text> : null}
      <View style={{ width: 1, height: 14, backgroundColor: c.border }} />
      <Text style={{ fontSize: 12, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{n}</Text>
      <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted, marginLeft: -2 }}>dispatched</Text>
    </Pressable>
  );
}

const since = (t: string | null) => (t ? `${age(t)} ago` : "never");

function stateLine(o: Overseer): string {
  switch (o.state) {
    case "running": return `Since ${since(o.since)} on ${o.host ?? "this host"} · seen ${since(o.seen)}`;
    case "paused": return `Quota guard stopped new work · overseer seen ${since(o.seen)}`;
    case "stopped": return `A maintainer stopped dispatching${o.detail ? ` · overseer seen ${since(o.seen)}` : ""}`;
    case "scheduled": return `No overseer; the scheduled dispatcher ran ${since(o.dispatcherAt)}`;
    case "off": return o.detail ? `No overseer or dispatcher run lately · last ${o.detail}` : "No overseer and no dispatcher run on this host yet";
    case "unknown": return `This host has no APM state for ${o.repo}`;
  }
}

// Read-only details. The open items query runs here, outside the Modal content (a portal host on native).
export function OverseerSheet({ data, onClose }: { data: Overseer | null; onClose(): void }) {
  const { c, compact } = useUi();
  const toast = useToast();
  const fetchItems = useRpc(overseerItems);
  const items = useQuery({
    queryKey: ["apm", "overseer-items", data?.repo, data?.dispatched.join(",")],
    queryFn: () => fetchItems({ repo: data!.repo }),
    enabled: !!data && data.dispatched.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const o = data;
  const s = o ? OVERSEER[o.state] : null;
  const row = (label: string, value: string, mono = false) => (
    <View style={{ flexDirection: "row", gap: 12 }}>
      <Text style={{ width: compact ? 96 : 120, fontSize: 13, fontWeight: "500", color: c.foregroundMuted }}>{label}</Text>
      <Text selectable style={{ flex: 1, fontSize: mono ? 12 : 13, color: c.foreground, fontFamily: mono ? MONO : undefined }}>{value}</Text>
    </View>
  );
  const rule = { borderTopWidth: 1, borderColor: c.border, paddingTop: 12 } as const;
  const cmd = "run the apm-overseer skill";
  return (
    <Sheet title={o ? `Overseer · ${o.repo}` : "Overseer"} open={!!o} onOpenChange={(v) => { if (!v) onClose(); }} contentContainerStyle={{ gap: 12 }}>
      {o && s ? (
        <>
          <View style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name={s.icon} size={18} color={c[s.color]} />
              <Text style={{ fontSize: 16, fontWeight: "600", color: c[s.color] }}>{s.word}</Text>
              {o.detail ? <Text style={{ fontSize: 14, fontWeight: "500", color: c.foregroundMuted }}>· {o.detail}</Text> : null}
            </View>
            <Text style={{ fontSize: 13, color: c.foregroundMuted }}>{stateLine(o)}</Text>
          </View>
          {o.state !== "unknown" ? (
            <View style={{ ...rule, gap: 8 }}>
              {row("Watch", o.watching ? "Waiting for signals" : "Not running")}
              {row("Dispatcher", o.dispatcherAt ? `Last run ${since(o.dispatcherAt)}` : "Not scheduled")}
              {row("Quota", o.quota ?? "—")}
              {o.dir ? row("Records", o.dir, true) : null}
            </View>
          ) : null}
          <View style={{ ...rule, gap: 2 }}>
            <View style={{ flexDirection: "row", gap: 6, marginBottom: 4 }}>
              <Text accessibilityRole="header" style={{ fontSize: 12, fontWeight: "600", color: c.foregroundMuted }}>Dispatched</Text>
              <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>
                {o.dispatched.length}{items.data ? ` · ${items.data.open.length} open` : ""}
              </Text>
            </View>
            {!o.dispatched.length ? <Text style={{ fontSize: 13, color: c.foregroundMuted }}>Nothing dispatched on this host yet.</Text>
              : items.error ? <InlineError text="Couldn't load the open items" onRetry={() => void items.refetch()} />
              : !items.data ? <View style={{ height: 12, width: "60%", borderRadius: 4, backgroundColor: c.surface2 }} />
              : !items.data.open.length ? <Text style={{ fontSize: 13, color: c.foregroundMuted }}>All of them are closed.</Text>
              : items.data.open.map((x) => (
                <Pressable key={x.number} accessibilityRole="link" accessibilityLabel={`Open ${x.pr ? "PR" : "issue"} #${x.number}: ${x.title}`} onPress={() => open(x.url)}
                  style={(st) => ({ minHeight: compact ? 44 : 36, flexDirection: "row", alignItems: "center", gap: 8, borderRadius: 6,
                    backgroundColor: (st as PressState).hovered || st.pressed ? c.surface2 : "transparent" })}>
                  <Text style={{ fontSize: 13, color: c.foregroundMuted, fontVariant: TABULAR }}>{x.pr ? "PR " : ""}#{x.number}</Text>
                  <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, color: c.foreground }}>{x.title}</Text>
                  {x.state ? <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{x.state}</Text> : null}
                  <Text style={{ fontSize: 12, color: c.foregroundMuted, fontVariant: TABULAR }}>{age(x.updatedAt)}</Text>
                </Pressable>
              ))}
          </View>
          {o.state === "off" || o.state === "unknown" ? (
            <View style={{ ...rule, gap: 8 }}>
              <Text style={{ fontSize: 13, color: c.foregroundMuted }}>
                {o.state === "off" ? `Start one from an agent chat in this host's checkout of ${o.repo}:`
                  : "The overseer reads and writes its state in the checkout on the machine it runs on; this host has none for this repository."}
              </Text>
              {o.state === "off" ? (
                <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: c.surface2, borderRadius: 6, paddingLeft: 8 }}>
                  <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: 12, color: c.foreground }}>{cmd}</Text>
                  <IconButton icon="Copy" label="Copy command" onPress={() => void copyText(cmd).then(() => toast.show("Copied"), () => toast.error("Couldn't copy"))} />
                </View>
              ) : null}
            </View>
          ) : o.state === "paused" ? (
            <Text style={{ ...rule, fontSize: 13, color: c.foregroundMuted }}>New work starts again when the quota window resets, or after <Text style={{ fontFamily: MONO, fontSize: 12 }}>apm-flow quota resume</Text> in the repository.</Text>
          ) : null}
        </>
      ) : null}
    </Sheet>
  );
}
