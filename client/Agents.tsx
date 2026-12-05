// Agent avatars on PR and issue cards (docs/design.md 2.6): one avatar per current or past agent, the provider's own
// shape and face, the role's shade of that provider's family and its badge, a Docker-style name. Active agents pulse
// with a breathing ring in their own shade; past agents have no ring. Pressing opens the agent in Paseo.
import { useAgents, type Group, type AgentRef } from "@getpaseo/plugin/client";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Easing, Platform, Pressable, Text, View, type ViewStyle } from "react-native";
import {
  AGENT_COLORS, AGENT_ROLES, agentLabel, cardAgents, issueCardAgents, ROLE_ICON, ROLE_LABEL, rowLabel, stateWord, statusRank, time, visibleAgents,
  type AgentProvider, type CardAgent, type PaseoAgentInfo,
} from "../shared/agents";
import type { LedgerAgentView } from "../shared/contracts";
import { age } from "./format";
import { Sheet, TABULAR, useUi } from "./kit";

type AgentsCtx = { snapshots: Map<string, PaseoAgentInfo>; overseers: Map<string, string>; openAgent?: (agentId: string) => void };
const AgentsContext = createContext<AgentsCtx | null>(null);

// The Paseo snapshots the cards need: agents labelled for APM, plus the ids the ledgers and overseers name. The SDK's
// public hooks return refs; groupBy carries each snapshot's fields in its group key, so one subscription serves
// every card and re-renders when a status changes.
function useSnapshots(wanted: Set<string>): Map<string, PaseoAgentInfo> {
  const query = useMemo(() => ({
    where: (a: PluginAgentSnapshot) => wanted.has(a.id) || !!a.labels["apm.issue"] || !!a.labels["apm.pr"],
    groupBy: (a: PluginAgentSnapshot) => JSON.stringify({
      id: a.id, provider: a.provider, model: a.model, status: a.status, requiresAttention: a.requiresAttention,
      attentionReason: a.attentionReason, createdAt: a.createdAt,
      labels: { "apm.issue": a.labels["apm.issue"] ?? "", "apm.pr": a.labels["apm.pr"] ?? "", "apm.role": a.labels["apm.role"] ?? "" },
    } satisfies PaseoAgentInfo),
  }), [wanted]);
  const groups = useAgents(query) as readonly Group<AgentRef>[];
  const keys = groups.map((g) => g.key).join("\n");
  return useMemo(() => {
    const m = new Map<string, PaseoAgentInfo>();
    for (const k of keys ? keys.split("\n") : []) {
      try {
        const s = JSON.parse(k) as PaseoAgentInfo;
        m.set(s.id, s);
      } catch {}
    }
    return m;
  }, [keys]);
}

export type AgentCardTarget = { repo: string; number: number; issues?: number[]; agents: LedgerAgentView[] };

export function AgentsProvider(p: { items: { agents: LedgerAgentView[] }[]; overseers: { repo: string; agentId: string }[]; openAgent?: (agentId: string) => void; children: ReactNode }) {
  const wantedKey = [...p.items.flatMap((x) => x.agents.map((a) => a.id)), ...p.overseers.map((o) => o.agentId)].sort().join(",");
  const wanted = useMemo(() => new Set(wantedKey ? wantedKey.split(",") : []), [wantedKey]);
  const snapshots = useSnapshots(wanted);
  const overseerKey = p.overseers.map((o) => `${o.repo.toLowerCase()}=${o.agentId}`).join(",");
  const value = useMemo<AgentsCtx>(() => ({
    snapshots, overseers: new Map(p.overseers.map((o) => [o.repo.toLowerCase(), o.agentId])), openAgent: p.openAgent,
  }), [snapshots, overseerKey, p.openAgent]); // eslint-disable-line react-hooks/exhaustive-deps -- overseerKey stands for p.overseers
  return <AgentsContext.Provider value={value}>{p.children}</AgentsContext.Provider>;
}

// The agents of one PR or issue card (current and past), merged and ordered; [] outside a provider.
function useCardAgents(item: AgentCardTarget, activeOnly: boolean): { list: CardAgent[]; press(a: CardAgent): (() => void) | null } {
  const ctx = useContext(AgentsContext);
  return useMemo(() => {
    if (!ctx) return { list: [], press: () => null };
    const overseer = ctx.overseers.get(item.repo.toLowerCase()) ?? null;
    const numbers = item.issues?.length ? [item.number, ...item.issues] : [item.number];
    const all = cardAgents({ repo: item.repo, number: item.number, numbers, ledger: item.agents, snapshots: ctx.snapshots, overseer });
    const list = activeOnly ? issueCardAgents(all, false) : all;
    const open = ctx.openAgent;
    // No navigation (an older host): nothing is pressable, the avatars still show who is on the card.
    const press = (a: CardAgent) => (!open || !a.open ? null : () => open(a.open === "self" ? a.id : overseer!));
    return { list, press };
  }, [ctx, item, activeOnly]);
}

/* ---------- The avatar ---------- */

type Shape = { radius: (s: number) => Pick<ViewStyle, "borderTopLeftRadius" | "borderTopRightRadius" | "borderBottomLeftRadius" | "borderBottomRightRadius"> };
const corners = (top: number, bottom: number) => ({ borderTopLeftRadius: top, borderTopRightRadius: top, borderBottomLeftRadius: bottom, borderBottomRightRadius: bottom });
const SHAPES: Record<AgentProvider, Shape> = {
  claude: { radius: (s) => corners(s / 2, s / 2) },
  codex: { radius: (s) => corners(s * 0.22, s * 0.22) },
  agy: { radius: (s) => corners(s / 2, s * 0.18) },
  other: { radius: (s) => corners(s / 2, s / 2) },
};
const grow = (r: ReturnType<Shape["radius"]>, by: number) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, (v as number) + by])) as ReturnType<Shape["radius"]>;

// A white feature at fractions of the size.
const dot = (s: number, x: number, y: number, w: number, h: number, radius: number, color = "#fff"): ViewStyle =>
  ({ position: "absolute", left: x * s, top: y * s, width: w * s, height: h * s, borderRadius: radius * s, backgroundColor: color });

function Face({ provider, size: s, fill }: { provider: AgentProvider; size: number; fill: string }) {
  switch (provider) {
    case "claude": // dot eyes and a smile: the bottom half of a ring
      return (
        <>
          <View style={dot(s, 0.25, 0.32, 0.17, 0.17, 0.085)} />
          <View style={dot(s, 0.58, 0.32, 0.17, 0.17, 0.085)} />
          <View style={{ position: "absolute", left: 0.3 * s, top: 0.56 * s, width: 0.4 * s, height: 0.18 * s, borderWidth: Math.max(1.5, 0.07 * s), borderTopWidth: 0,
            borderColor: "#fff", borderBottomLeftRadius: 0.22 * s, borderBottomRightRadius: 0.22 * s }} />
        </>
      );
    case "codex": // square eyes and a terminal cursor
      return (
        <>
          <View style={dot(s, 0.24, 0.3, 0.17, 0.17, 0.03)} />
          <View style={dot(s, 0.59, 0.3, 0.17, 0.17, 0.03)} />
          <View style={dot(s, 0.24, 0.66, 0.24, 0.08, 0.02)} />
        </>
      );
    case "agy": // a visor, with the eyes showing through it
      return (
        <>
          <View style={dot(s, 0.15, 0.32, 0.7, 0.28, 0.14)} />
          <View style={dot(s, 0.3, 0.39, 0.14, 0.14, 0.07, fill)} />
          <View style={dot(s, 0.56, 0.39, 0.14, 0.14, 0.07, fill)} />
        </>
      );
    default:
      return (
        <>
          <View style={dot(s, 0.27, 0.4, 0.17, 0.17, 0.085)} />
          <View style={dot(s, 0.56, 0.4, 0.17, 0.17, 0.085)} />
        </>
      );
  }
}

// Slow breathing glow around an active (running) avatar, matched to its color scheme.
// Respects reduceMotion by rendering a static solid ring.
function RunningRing({ size, radius, color }: { size: number; radius: ReturnType<Shape["radius"]>; color: string }) {
  const { reduceMotion } = useUi();
  const breath = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduceMotion) {
      breath.setValue(1);
      return;
    }
    breath.setValue(0);
    const useNativeDriver = Platform.OS !== "web";
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(breath, { toValue: 1, duration: 1200, easing: Easing.inOut(Easing.sin), useNativeDriver }),
        Animated.timing(breath, { toValue: 0, duration: 1200, easing: Easing.inOut(Easing.sin), useNativeDriver }),
      ]),
    );
    loop.start();
    return () => loop.stop();
  }, [breath, reduceMotion]);

  if (reduceMotion) {
    return (
      <View pointerEvents="none" style={{ position: "absolute", left: -4, top: -4, width: size + 8, height: size + 8, borderWidth: 2, borderStyle: "solid", borderColor: color, ...grow(radius, 4) }} />
    );
  }
  const ringOpacity = breath.interpolate({ inputRange: [0, 1], outputRange: [0.4, 1] });
  const ringScale = breath.interpolate({ inputRange: [0, 1], outputRange: [0.99, 1.04] });
  const glowOpacity = breath.interpolate({ inputRange: [0, 1], outputRange: [0.06, 0.36] });
  const glowScale = breath.interpolate({ inputRange: [0, 1], outputRange: [0.98, 1.1] });
  return (
    <>
      <Animated.View pointerEvents="none" style={{ position: "absolute", left: -6, top: -6, width: size + 12, height: size + 12, borderWidth: 2, borderStyle: "solid", borderColor: color,
        ...grow(radius, 6), opacity: glowOpacity, transform: [{ scale: glowScale }] }} />
      <Animated.View pointerEvents="none" style={{ position: "absolute", left: -4, top: -4, width: size + 8, height: size + 8, borderWidth: 2, borderStyle: "solid", borderColor: color,
        ...grow(radius, 4), opacity: ringOpacity, transform: [{ scale: ringScale }] }} />
    </>
  );
}

// The face, the ring for its state and the role badge. `cut` is the surface the badge is cut out of.
export function AgentAvatar({ agent, size, cut }: { agent: CardAgent; size: number; cut: string }) {
  const { c } = useUi();
  const fill = AGENT_COLORS[agent.provider][agent.role];
  const radius = SHAPES[agent.provider].radius(size);
  const badge = size >= 28 ? 16 : 14;
  return (
    <View style={{ width: size, height: size }}>
      {agent.status === "idle" ? null
        : agent.status === "attention" ? (
          // A dashed border renders only with a single radius on native, so the attention ring takes the largest corner.
          <View pointerEvents="none" style={{ position: "absolute", left: -4, top: -4, width: size + 8, height: size + 8, borderWidth: 2,
            borderRadius: Math.max(...Object.values(radius).map(Number)) + 4, borderStyle: "dashed", borderColor: c.statusWarning }} />
        ) : <RunningRing size={size} radius={radius} color={fill} />}
      <View style={{ width: size, height: size, overflow: "hidden", backgroundColor: fill, ...radius }}>
        <Face provider={agent.provider} size={size} fill={fill} />
      </View>
      <View style={{ position: "absolute", right: -6, bottom: -6, width: badge + 4, height: badge + 4, borderRadius: (badge + 4) / 2, borderWidth: 2, borderColor: cut,
        backgroundColor: fill, alignItems: "center", justifyContent: "center" }}>
        <Icon name={ROLE_ICON[agent.role]} size={size >= 28 ? 11 : 10} color="#fff" />
      </View>
    </View>
  );
}

/* ---------- The row on a card ---------- */

export function AgentRow({ item, refText, activeOnly = false }: { item: AgentCardTarget; refText: string; activeOnly?: boolean }) {
  const { c, touch } = useUi();
  const { list, press } = useCardAgents(item, activeOnly);
  const [listOpen, setListOpen] = useState(false);
  if (!list.length) return null;
  const { shown, hidden } = visibleAgents(list);
  const size = touch ? 28 : 24;
  const more = hidden.length ? (
    <View style={{ height: size, minWidth: size, paddingHorizontal: 6, borderRadius: size / 2, backgroundColor: c.surface2, alignItems: "center", justifyContent: "center" }}>
      {hidden.some((a) => a.status === "attention") ? (
        <View style={{ position: "absolute", left: -4, top: -4, right: -4, bottom: -4, borderRadius: size / 2 + 4, borderWidth: 2, borderStyle: "dashed", borderColor: c.statusWarning }} />
      ) : null}
      <Text style={{ fontSize: 12, fontWeight: "500", color: c.foreground, fontVariant: TABULAR }}>+{hidden.length}</Text>
    </View>
  ) : null;
  // Mounted only while open: every PR card would otherwise hold a closed host Modal.
  const sheet = listOpen ? <AgentsSheet title={`Agents on ${refText}`} list={list} refText={refText} press={press} open onClose={() => setListOpen(false)} /> : null;
  // Touch: the whole row is one target of at least 44, opening the agent, or the list when there are several.
  if (touch) {
    const one = list.length === 1 ? press(list[0]) : null;
    const onPress = list.length === 1 ? one : () => setListOpen(true);
    const label = list.length === 1 ? agentLabel(list[0], refText, !!one) : rowLabel(list, refText);
    return (
      <>
        <Pressable accessibilityRole={onPress ? "button" : "image"} accessibilityLabel={label} disabled={!onPress} onPress={onPress ?? undefined} hitSlop={8}
          style={({ pressed }) => ({ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 6, opacity: pressed ? 0.85 : 1 })}>
          {shown.map((a) => <AgentAvatar key={a.id} agent={a} size={size} cut={c.surface1} />)}
          {more}
        </Pressable>
        {sheet}
      </>
    );
  }
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingLeft: 4, paddingRight: 6, paddingVertical: 4, flexShrink: 0 }}>
      {shown.map((a) => {
        const onPress = press(a);
        const label = agentLabel(a, refText, !!onPress);
        return onPress ? (
          <Pressable key={a.id} accessibilityRole="button" accessibilityLabel={label} onPress={onPress} hitSlop={6}
            // @ts-expect-error react-native-web renders `title` as the tooltip; RN's types do not declare it.
            title={label}
            style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1 })}>
            <AgentAvatar agent={a} size={size} cut={c.surface1} />
          </Pressable>
        ) : (
          // @ts-expect-error see above
          <View key={a.id} accessibilityRole="image" accessibilityLabel={label} title={label}>
            <AgentAvatar agent={a} size={size} cut={c.surface1} />
          </View>
        );
      })}
      {more ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`${list.length} agents on ${refText}, show all`} onPress={() => setListOpen(true)} hitSlop={6}
          style={({ pressed }) => ({ opacity: pressed ? 0.85 : 1 })}>
          {more}
        </Pressable>
      ) : null}
      {sheet}
    </View>
  );
}

/* ---------- The agents list ---------- */

function AgentsSheet(p: { title: string; list: CardAgent[]; refText: string; press(a: CardAgent): (() => void) | null; open: boolean; onClose(): void }) {
  // Lifecycle order in the list (active before past within a role); the card's order (rings first) is for truncation.
  const rows = [...p.list].sort((x, y) => lifecycle(x) - lifecycle(y) || statusRank(x) - statusRank(y) || time(y.since) - time(x.since));
  return (
    <Sheet title={p.title} open={p.open} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ paddingVertical: 8, gap: 0 }}>
      {rows.map((a) => <AgentListRow key={a.id} agent={a} refText={p.refText} onPress={p.press(a)} onClose={p.onClose} />)}
    </Sheet>
  );
}
const lifecycle = (a: CardAgent) => AGENT_ROLES.indexOf(a.role);

const STATE_TEXT = (a: CardAgent) => {
  const w = stateWord(a);
  return a.status === "attention" ? "Needs input" : w[0].toUpperCase() + w.slice(1);
};

function AgentListRow({ agent: a, refText, onPress, onClose }: { agent: CardAgent; refText: string; onPress: (() => void) | null; onClose(): void }) {
  const { c } = useUi();
  const detail = [a.provider === "other" ? null : a.provider, a.model, STATE_TEXT(a), a.since ? age(a.since) : null, a.open ? null : "no Paseo conversation"].filter(Boolean).join(" · ");
  return (
    <Pressable accessibilityRole={onPress ? "button" : "text"} accessibilityLabel={agentLabel(a, refText, !!onPress)} disabled={!onPress}
      onPress={onPress ? () => { onClose(); onPress(); } : undefined}
      style={({ pressed }) => ({ minHeight: 56, paddingHorizontal: 16, paddingVertical: 8, flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.85 : 1 })}>
      <AgentAvatar agent={a} size={28} cut={c.surface0} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", gap: 6, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 14, fontWeight: "500", color: c.foreground }}>{a.name}</Text>
          <Text style={{ fontSize: 14, color: c.foregroundMuted }}>· {ROLE_LABEL[a.role]}</Text>
        </View>
        <Text numberOfLines={2} style={{ fontSize: 12, lineHeight: 16, color: c.foregroundMuted }}>{detail}</Text>
      </View>
      {onPress ? <Icon name="ChevronRight" size={16} color={c.foregroundMuted} /> : null}
    </Pressable>
  );
}

