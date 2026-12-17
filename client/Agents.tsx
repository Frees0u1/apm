// Agent avatars on PR and issue cards (docs/design.md 2.6): one avatar per current or past agent, the provider's own
// shape and face, the role's shade of that provider's family and its badge, a Docker-style name. Active agents pulse
// with a breathing ring in their own shade; past agents have no ring. Pressing opens the agent's profile, whose button opens it in Paseo.
import { useAgents, type Group, type AgentRef } from "@getpaseo/plugin/client";
import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Animated, Easing, Platform, Text, View, type ViewStyle } from "react-native";
import {
  AGENT_COLORS, AGENT_ROLES, agentLabel, agentWho, cardAgents, issueCardAgents, profileAction, ROLE_ICON, ROLE_LABEL, rowLabel, stateWord, statusRank, time, visibleAgents,
  type AgentProvider, type CardAgent, type PaseoAgentInfo,
} from "../shared/agents";
import type { LedgerAgentView } from "../shared/contracts";
import { ignore } from "../shared/ignore.mjs";
import { age } from "./format";
import { Btn, PickRow, Sheet, TABULAR, useUi, Press } from "./kit";
import { useAnimatedValue } from "./motion";
import { isDarkSurface } from "./tint";
import { avatar, optical, space, type } from "./tokens";
import { vendorIcon, type Vendor } from "./vendor-icons";

type AgentsCtx = { snapshots: Map<string, PaseoAgentInfo>; supervisors: Map<string, string>; openAgent?: (agentId: string) => void };
const AgentsContext = createContext<AgentsCtx | null>(null);

// The Paseo snapshots the cards need: agents labelled for APM, plus the ids the ledgers and supervisors name. The SDK's
// public hooks return refs; groupBy carries each snapshot's fields in its group key, so one subscription serves
// every card and re-renders when a status changes.
function useSnapshots(wanted: Set<string>): Map<string, PaseoAgentInfo> {
  const query = useMemo(() => ({
    where: (a: PluginAgentSnapshot) => wanted.has(a.id) || !!a.labels["apm.issue"] || !!a.labels["apm.pr"],
    groupBy: (a: PluginAgentSnapshot) => JSON.stringify({
      id: a.id, provider: a.provider, model: a.model, status: a.status, requiresAttention: a.requiresAttention,
      attentionReason: a.attentionReason, createdAt: a.createdAt,
      labels: { "apm.repo": a.labels["apm.repo"] ?? "", "apm.issue": a.labels["apm.issue"] ?? "", "apm.pr": a.labels["apm.pr"] ?? "", "apm.role": a.labels["apm.role"] ?? "" },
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
      } catch (e) {
        ignore("a snapshot that is not valid JSON is skipped", e);
      }
    }
    return m;
  }, [keys]);
}

export type AgentCardTarget = { repo: string; number: number; issues?: number[]; agents: LedgerAgentView[] };

export function AgentsProvider(p: { items: { agents: LedgerAgentView[] }[]; supervisors: { repo: string; agentId: string }[]; openAgent?: (agentId: string) => void; children: ReactNode }) {
  const wantedKey = [...p.items.flatMap((x) => x.agents.map((a) => a.id)), ...p.supervisors.map((o) => o.agentId)].sort().join(",");
  const wanted = useMemo(() => new Set(wantedKey ? wantedKey.split(",") : []), [wantedKey]);
  const snapshots = useSnapshots(wanted);
  const supervisorKey = p.supervisors.map((o) => `${o.repo.toLowerCase()}=${o.agentId}`).join(",");
  const value = useMemo<AgentsCtx>(() => ({
    snapshots, supervisors: new Map(p.supervisors.map((o) => [o.repo.toLowerCase(), o.agentId])), openAgent: p.openAgent,
  }), [snapshots, supervisorKey, p.openAgent]); // eslint-disable-line react-hooks/exhaustive-deps -- supervisorKey stands for p.supervisors
  return <AgentsContext.Provider value={value}>{p.children}</AgentsContext.Provider>;
}

// The agents of one PR or issue card (current and past), merged and ordered; [] outside a provider.
function useCardAgents(item: AgentCardTarget, activeOnly: boolean): { list: CardAgent[]; press(a: CardAgent): (() => void) | null } {
  const ctx = useContext(AgentsContext);
  return useMemo(() => {
    if (!ctx) return { list: [], press: () => null };
    const supervisor = ctx.supervisors.get(item.repo.toLowerCase()) ?? null;
    const numbers = item.issues?.length ? [item.number, ...item.issues] : [item.number];
    const all = cardAgents({ repo: item.repo, number: item.number, numbers, ledger: item.agents, snapshots: ctx.snapshots, supervisor });
    const list = activeOnly ? issueCardAgents(all, false) : all;
    const open = ctx.openAgent;
    // No navigation (an older host): nothing is pressable, the avatars still show who is on the card.
    const press = (a: CardAgent) => (!open || !a.open || (a.open === "supervisor" && !supervisor) ? null : () => open(a.open === "self" ? a.id : supervisor!));
    return { list, press };
  }, [ctx, item, activeOnly]);
}

// The live Paseo agent id for a card (an agent with a live Paseo snapshot, preferring active/attention first), or null.
export function useLiveAgentId(item: AgentCardTarget): string | null {
  const { list } = useCardAgents(item, false);
  return list.find((a) => a.open === "self")?.id ?? null;
}

/* ---------- The avatar ---------- */

type Shape = { radius: (s: number) => Pick<ViewStyle, "borderTopLeftRadius" | "borderTopRightRadius" | "borderBottomLeftRadius" | "borderBottomRightRadius"> };
const corners = (top: number, bottom: number) => ({ borderTopLeftRadius: top, borderTopRightRadius: top, borderBottomLeftRadius: bottom, borderBottomRightRadius: bottom });
const SHAPES: Record<AgentProvider, Shape> = {
  claude: { radius: (s) => corners(s / 2, s / 2) },
  codex: { radius: (s) => corners(s * 0.22, s * 0.22) },
  agy: { radius: (s) => corners(s / 2, s * 0.18) },
  codebuddy: { radius: (s) => corners(s * 0.36, s * 0.36) },
  opencode: { radius: (s) => corners(s / 2, s * 0.1) },
  muse: { radius: (s) => corners(s * 0.36, s / 2) },
  other: { radius: (s) => corners(s / 2, s / 2) },
};
// The provider's shape at a size, for other drawings of the same agent (the Agents tab's robots).
export const providerRadius = (provider: AgentProvider, size: number) => SHAPES[provider].radius(size);
const grow = (r: ReturnType<Shape["radius"]>, by: number) =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, (v as number) + by])) as ReturnType<Shape["radius"]>;

// A white feature at fractions of the size.
const dot = (s: number, x: number, y: number, w: number, h: number, radius: number, color = "#fff"): ViewStyle =>
  ({ position: "absolute", left: x * s, top: y * s, width: w * s, height: h * s, borderRadius: radius * s, backgroundColor: color });

export function Face({ provider, size: s, fill }: { provider: AgentProvider; size: number; fill: string }) {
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
    case "codebuddy": // tall pill eyes and a flat mouth: a chat bubble's calm face
      return (
        <>
          <View style={dot(s, 0.28, 0.28, 0.14, 0.26, 0.07)} />
          <View style={dot(s, 0.58, 0.28, 0.14, 0.26, 0.07)} />
          <View style={dot(s, 0.34, 0.68, 0.32, 0.07, 0.035)} />
        </>
      );
    case "opencode": // angle brackets `< >`: two slanted strokes each, as in code
      return (
        <>
          {[[0.2, 0.34, 40], [0.2, 0.5, -40], [0.62, 0.34, -40], [0.62, 0.5, 40]].map(([x, y, deg], i) => (
            <View key={i} style={{ ...dot(s, x, y, 0.2, 0.07, 0.035), transform: [{ rotate: `${deg}deg` }] }} />
          ))}
        </>
      );
    case "muse": // dot eyes and a diamond spark: a flash of inspiration
      return (
        <>
          <View style={dot(s, 0.25, 0.3, 0.16, 0.16, 0.08)} />
          <View style={dot(s, 0.59, 0.3, 0.16, 0.16, 0.08)} />
          <View style={{ ...dot(s, 0.44, 0.6, 0.12, 0.12, 0.02), transform: [{ rotate: "45deg" }] }} />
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

// One half of a breath. The first version (0.4-1 opacity, 1.04 scale) was too faint to notice at a glance, so the
// ring keeps a visible floor and a clear swing; this period is calmer than 1 s.
const BREATH_MS = 1600;

// Breathing glow around an active (running) avatar, matched to its color scheme.
// Respects reduceMotion (the shared useReduceMotion of ./motion, through useUi) by rendering a static solid ring.
export function RunningRing({ size, radius, color }: { size: number; radius: ReturnType<Shape["radius"]>; color: string }) {
  const { reduceMotion } = useUi();
  const breath = useAnimatedValue(0);
  useEffect(() => {
    if (reduceMotion) {
      breath.setValue(1);
      return;
    }
    breath.setValue(0);
    const useNativeDriver = Platform.OS !== "web";
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(breath, { toValue: 1, duration: BREATH_MS, easing: Easing.inOut(Easing.sin), useNativeDriver }),
        Animated.timing(breath, { toValue: 0, duration: BREATH_MS, easing: Easing.inOut(Easing.sin), useNativeDriver }),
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
  const ringOpacity = breath.interpolate({ inputRange: [0, 1], outputRange: [0.35, 1] });
  const ringScale = breath.interpolate({ inputRange: [0, 1], outputRange: [0.96, 1.1] });
  const glowOpacity = breath.interpolate({ inputRange: [0, 1], outputRange: [0, 0.5] });
  const haloOpacity = breath.interpolate({ inputRange: [0, 1], outputRange: [0, 0.15] });
  const glowScale = breath.interpolate({ inputRange: [0, 1], outputRange: [0.95, 1.2] });
  return (
    <>
      <Animated.View pointerEvents="none" style={{ position: "absolute", left: -6, top: -6, width: size + 12, height: size + 12, backgroundColor: color,
        ...grow(radius, 6), opacity: haloOpacity, transform: [{ scale: glowScale }] }} />
      <Animated.View pointerEvents="none" style={{ position: "absolute", left: -6, top: -6, width: size + 12, height: size + 12, borderWidth: 2, borderStyle: "solid", borderColor: color,
        ...grow(radius, 6), opacity: glowOpacity, transform: [{ scale: glowScale }] }} />
      <Animated.View pointerEvents="none" style={{ position: "absolute", left: -4, top: -4, width: size + 8, height: size + 8, borderWidth: 2, borderStyle: "solid", borderColor: color,
        ...grow(radius, 4), opacity: ringOpacity, transform: [{ scale: ringScale }] }} />
    </>
  );
}

// The vendor's official mark at `size`, or null when the vendor has none (the caller draws its fallback).
export function VendorMark({ vendor, size, dark }: { vendor: Vendor; size: number; dark?: boolean }) {
  const { base } = useUi();
  const icon = vendorIcon(vendor, dark ?? isDarkSurface(base.surface0));
  return icon ? <View style={{ width: size, height: size }}><Icon icon={icon} size={size} /></View> : null;
}

// The vendor mark on a neutral tile, inset so it reads at 24 px. Only for a provider that has a mark (AgentAvatar checks).
function MarkTile({ provider, size }: { provider: AgentProvider; size: number }) {
  const { base } = useUi();
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center", backgroundColor: isDarkSurface(base.surface0) ? "#2A2F2E" : "#FFFFFF" }}>
      <VendorMark vendor={provider} size={Math.round(size * 0.64)} />
    </View>
  );
}

// The face, the ring for its state and the role badge. `cut` is the surface the badge is cut out of.
export function AgentAvatar({ agent, size, cut }: { agent: CardAgent; size: number; cut: string }) {
  const { c } = useUi();
  const fill = AGENT_COLORS[agent.provider][agent.role];
  const radius = SHAPES[agent.provider].radius(size);
  const badge = size >= 28 ? 16 : 14;
  const hasMark = !!vendorIcon(agent.provider, false);
  return (
    <View style={{ width: size, height: size }}>
      {agent.status === "idle" ? null
        : agent.status === "attention" ? (
          // A dashed border renders only with a single radius on native, so the attention ring takes the largest corner.
          <View pointerEvents="none" style={{ position: "absolute", left: -4, top: -4, width: size + 8, height: size + 8, borderWidth: 2,
            borderRadius: Math.max(...Object.values(radius).map(Number)) + space[1], borderStyle: "dashed", borderColor: c.statusWarning }} />
        ) : <RunningRing size={size} radius={radius} color={fill} />}
      <View style={{ width: size, height: size, overflow: "hidden", backgroundColor: fill, borderWidth: hasMark ? 1 : 0, borderColor: c.border, ...radius }}>
        {hasMark ? <MarkTile provider={agent.provider} size={size} /> : <Face provider={agent.provider} size={size} fill={fill} />}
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
  const [profileId, setProfileId] = useState<string | null>(null);
  // Looked up on every render, so the sheet follows the agent's status and closes when the agent leaves the card.
  const profile = profileId ? list.find((a) => a.id === profileId) ?? null : null;
  if (!list.length) return null;
  const { shown, hidden } = visibleAgents(list);
  const size = touch ? avatar.md : avatar.sm;
  const more = hidden.length ? (
    <View style={{ height: size, minWidth: size, paddingHorizontal: space[1] + optical, borderRadius: size / 2, backgroundColor: c.surface2, alignItems: "center", justifyContent: "center" }}>
      {hidden.some((a) => a.status === "attention") ? (
        <View style={{ position: "absolute", left: -4, top: -4, right: -4, bottom: -4, borderRadius: size / 2 + space[1], borderWidth: 2, borderStyle: "dashed", borderColor: c.statusWarning }} />
      ) : null}
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foreground, fontVariant: TABULAR }}>+{hidden.length}</Text>
    </View>
  ) : null;
  // Mounted only while open: every PR card would otherwise hold a closed host Modal.
  const profileSheet = profile ? <AgentProfile agent={profile} refText={refText} onOpen={press(profile)} onClose={() => setProfileId(null)} /> : null;
  const sheet = listOpen ? <AgentsSheet title={`Agents on ${refText}`} list={list} refText={refText} onProfile={(a) => { setListOpen(false); setProfileId(a.id); }} open onClose={() => setListOpen(false)} /> : null;
  // Touch: the whole row is one target of at least 44, opening the agent, or the list when there are several.
  if (touch) {
    const only = list.length === 1 ? list[0] : null;
    const onPress = only ? () => setProfileId(only.id) : () => setListOpen(true);
    const label = only ? profileLabel(only, refText) : rowLabel(list, refText);
    return (
      <>
        <Press accessibilityRole="button" accessibilityLabel={label} onPress={onPress} hitSlop={8}
          style={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: space[2] + optical, paddingHorizontal: space[1] + optical }}>
          {shown.map((a) => <AgentAvatar key={a.id} agent={a} size={size} cut={c.surface1} />)}
          {more}
        </Press>
        {sheet}
        {profileSheet}
      </>
    );
  }
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[3], paddingLeft: space[1], paddingRight: space[1] + optical, paddingVertical: space[1], flexShrink: 0 }}>
      {shown.map((a) => {
        const label = profileLabel(a, refText);
        return (
          <Press key={a.id} accessibilityRole="button" accessibilityLabel={label} onPress={() => setProfileId(a.id)} hitSlop={6} hover={false}
            title={agentLabel(a, refText, false)}>
            <AgentAvatar agent={a} size={size} cut={c.surface1} />
          </Press>
        );
      })}
      {more ? (
        <Press accessibilityRole="button" accessibilityLabel={`${list.length} agents on ${refText}, show all`} onPress={() => setListOpen(true)} hitSlop={6} hover={false}>
          {more}
        </Press>
      ) : null}
      {sheet}
      {profileSheet}
    </View>
  );
}

/* ---------- The profile ---------- */

const profileLabel = (a: CardAgent, ref: string) => `Profile of ${agentWho(a, ref)}${a.status === "idle" ? "" : `, ${stateWord(a)}`}`;

// Opened by pressing an avatar. The one button opens the agent's Paseo conversation; with none, a line says why.
export function AgentProfile(p: { agent: CardAgent; refText: string; onOpen: (() => void) | null; onClose(): void }) {
  const { c } = useUi();
  const a = p.agent;
  const action = profileAction(a, !!p.onOpen);
  const facts: [string, string][] = [
    ["Role", ROLE_LABEL[a.role]],
    ["Provider", a.provider === "other" ? "Unknown" : a.provider],
    ...(a.model ? [["Model", a.model] as [string, string]] : []),
    ["State", STATE_TEXT(a)],
    ...(a.since ? [["Since", `${age(a.since)} ago`] as [string, string]] : []),
    ["Working on", p.refText],
  ];
  return (
    <Sheet title="Agent profile" open onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ padding: space[4], gap: space[4] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] + optical }}>
        <View style={{ padding: space[2] }}><AgentAvatar agent={a} size={avatar.lg} cut={c.surface0} /></View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ fontSize: type.section.fontSize, fontWeight: "600", color: c.foreground }}>{a.name}</Text>
          <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{ROLE_LABEL[a.role]}</Text>
        </View>
      </View>
      <View style={{ gap: space[1] + optical }}>
        {facts.map(([k, v]) => (
          <View key={k} style={{ flexDirection: "row", gap: space[3] }}>
            <Text style={{ width: 84, fontSize: type.body.fontSize, color: c.foregroundMuted }}>{k}</Text>
            <Text style={{ flex: 1, fontSize: type.body.fontSize, fontWeight: "500", color: c.foreground }}>{v}</Text>
          </View>
        ))}
      </View>
      {action.kind === "open" ? (
        <View style={{ gap: space[2] }}>
          <Btn kind="primary" full icon="MessageSquare" label={action.label} a11y={agentLabel(a, p.refText, true)}
            onPress={() => { const go = p.onOpen; p.onClose(); go?.(); }} />
          {action.note ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{action.note}</Text> : null}
        </View>
      ) : <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{action.note}</Text>}
    </Sheet>
  );
}

/* ---------- The agents list ---------- */

export function AgentsSheet(p: { title: string; list: CardAgent[]; refText: string; onProfile(a: CardAgent): void; open: boolean; onClose(): void }) {
  // Lifecycle order in the list (active before past within a role); the card's order (rings first) is for truncation.
  const rows = [...p.list].sort((x, y) => lifecycle(x) - lifecycle(y) || statusRank(x) - statusRank(y) || time(y.since) - time(x.since));
  return (
    <Sheet title={p.title} open={p.open} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ paddingVertical: space[2], gap: 0 }}>
      {rows.map((a) => <AgentListRow key={a.id} agent={a} refText={p.refText} onPress={() => p.onProfile(a)} />)}
    </Sheet>
  );
}
const lifecycle = (a: CardAgent) => AGENT_ROLES.indexOf(a.role);

const STATE_TEXT = (a: CardAgent) => {
  const w = stateWord(a);
  return a.status === "attention" ? "Needs input" : w[0].toUpperCase() + w.slice(1);
};

function AgentListRow({ agent: a, refText, onPress }: { agent: CardAgent; refText: string; onPress(): void }) {
  const { c } = useUi();
  const detail = [a.provider === "other" ? null : a.provider, a.model, STATE_TEXT(a), a.since ? age(a.since) : null, a.open ? null : "no Paseo conversation"].filter(Boolean).join(" · ");
  // The name truncates; the role after it and the chevron stay whole.
  return (
    <PickRow label={a.name} current={false} onPress={onPress} a11y={profileLabel(a, refText)} sub={detail}
      leading={<AgentAvatar agent={a} size={avatar.md} cut={c.surface0} />}
      detail={<>
        <Text style={{ fontSize: type.title.fontSize, color: c.foregroundMuted }}>· {ROLE_LABEL[a.role]}</Text>
        <Icon name="ChevronRight" size={16} color={c.foregroundMuted} />
      </>} />
  );
}

