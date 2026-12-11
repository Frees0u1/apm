// The APM status panel (docs/design.md section 9): the engine chip in each lane header, the
// APM view (the Status page). Its settings are the APM pane of Settings, in ApmSettings.tsx. Every read is a
// subscription the server pushes (server/apm.ts); every write is an RPC that answers with what the CLI said.
import { useRpc, useSettings, useSubscription } from "@getpaseo/plugin/client";
import { copyText, Icon, ScrollView, TextInput, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Animated, Pressable, Text, View } from "react-native";
import {
  ago, apmView, boardChanges, canCancel, canHandOff, canRetry, capacityOverride, clock, decideRpc, ENGINE, engineHeader, engineStatus, engineTickNow, filterRuns, inbox, inboxItems, needsAttention,
  holdMeta, holdTitle, MERGE_STAGE, mergeMeta, shortSha, overseerStart, permissionRespond, providerPause, refText, RUN_FILTERS, runCancel, runGet, runHandoff, runPill, runRetry, runsFeed, runtimeAction, runtimeExtend, providerWord, whoami,
  runtimeFeed, runtimeRelease, runtimeWhat, startedByText, untilText, webhookStatus, type EngineStatus, type Inbox, type InboxItem, type Narrative, type Promotion, type ProviderBlock, type RepoEngineSnapshot, type RunFilter, type RunRow, type RuntimeEntry, type WatchFact,
} from "../shared/contracts";
import { RunningRing } from "./Agents";
import { exitMs, meterFraction, useAnimatedNumber, useAnimatedValue, useMeter, usePresence, useRowMotion } from "./motion";
import { Banner, Btn, IconButton, InlineError, MONO, msg, open, PickRow, Segmented, Sheet, TABULAR, useUi, type C, Press, Skeleton, Empty } from "./kit";
import { cachedTone, stateFamily } from "./tint";
import { useNow } from "./useNow";
import { radius, space, type } from "./tokens";

const gh = (repo: string, n: number, pr: boolean) => `https://github.com/${repo}/${pr ? "pull" : "issues"}/${n}`;
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/* ---------- Data ---------- */

// The latest event of a subscription, with its connection state. A new repository starts empty.
function useFeed<T>(sub: Parameters<typeof useSubscription>[0], repo: string) {
  const [data, setData] = useState<{ repo: string; value: T } | null>(null);
  const state = useSubscription(sub, { repo }, (e) => setData({ repo, value: e as T }));
  return { data: data?.repo === repo ? data.value : null, state };
}
export const useEngineStatus = (repo: string) => useFeed<EngineStatus>(engineStatus as never, repo);
export function useRepoEngineSnapshot(repo: string): RepoEngineSnapshot {
  const status = useEngineStatus(repo);
  const box = useFeed<Inbox>(inbox as never, repo);
  const runs = useFeed<{ runs: RunRow[]; error: string | null }>(runsFeed as never, repo);
  const runtime = useFeed<{ entries: RuntimeEntry[]; error: string | null }>(runtimeFeed as never, repo);
  return {
    status: status.data,
    inbox: box.data,
    runs: runs.data?.runs ?? null,
    runtime: runtime.data?.entries ?? null,
  };
}

// Runs a write, shows what it said as a toast (or the error), and tracks which one is busy.
function useAct(toast: ToastApi) {
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (key: string, fn: () => Promise<{ message?: string }>, done?: string) => {
    setBusy(key);
    try {
      const r = await fn();
      toast.show(done ?? r.message ?? "Done", { variant: "success" });
      return true;
    } catch (e) {
      toast.error(msg(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, act };
}
export type Act = ReturnType<typeof useAct>;

// The maintainer's gh login, so a run they started reads "started by you".
function useMe(): string | null {
  const fetch = useRpc(whoami);
  const [me, setMe] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch({}).then((r) => live && setMe(r.user)).catch(() => {});
    return () => { live = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- run once on mount; the rpc function is new every render
  return me;
}

/* ---------- Lane chip (9.1) ---------- */

// [icon] State · profile | N runs · M wait. Compact drops the profile; the panel has it.
export function EngineChip({ repo, onOpen, dotOnly }: { repo: string; onOpen(): void; dotOnly?: boolean }) {
  const { c, compact, touch } = useUi();
  const { data, state } = useEngineStatus(repo);
  const height = compact ? 32 : 28;
  const now = useNow();
  if (!data) {
    if (state.status === "error") {
      return (
        <Press accessibilityRole="button" accessibilityLabel={`APM status of ${repo} unavailable. Open the APM panel`} onPress={onOpen} hitSlop={touch ? 8 : 2}
          style={{ height, paddingHorizontal: 10, borderRadius: radius.pill, borderWidth: 1, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Icon name="AlertCircle" size={14} color={c.foregroundMuted} />
          {dotOnly ? null : <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted }}>Status unavailable</Text>}
        </Press>
      );
    }
    return <View accessibilityLabel={`Loading the APM status of ${repo}`} aria-busy style={{ width: dotOnly ? height : 120, height, borderRadius: radius.pill, backgroundColor: c.surface2 }} />;
  }
  const h = engineHeader(data, now);
  const s = ENGINE[h.state];
  const word = h.state === "draining" ? `Draining (${data.counts.runs} left)` : s.word;
  const profile = compact ? null : data.panel?.profile.name;
  return (
    <Press accessibilityRole="button" onPress={onOpen} hitSlop={touch ? 8 : 2}
      accessibilityLabel={`APM engine of ${repo}: ${word}${profile ? `, profile ${profile}` : ""}, ${plural(data.counts.runs, "run")}, ${data.counts.waits} waiting on you. Open the APM panel`}
      style={(st) => ({
        height, paddingHorizontal: 10, borderRadius: radius.pill, borderWidth: 1, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: 6,
        backgroundColor: st.hovered || st.pressed ? c.surface2 : c.surface0,
      })}>
      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: c[s.color] }} />
      {dotOnly ? null : (
        <>
          <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c[s.color] }}>{word}</Text>
          {profile ? <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>· {profile}</Text> : null}
          <View style={{ width: 1, height: 14, backgroundColor: c.border }} />
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{data.counts.runs}</Text>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, marginLeft: -2 }}>{data.counts.runs === 1 ? "run" : "runs"}</Text>
          {data.counts.waits ? (
            <>
              <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.statusDanger, fontVariant: TABULAR }}>· {data.counts.waits}</Text>
              <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.statusDanger, marginLeft: -2 }}>wait</Text>
            </>
          ) : null}
        </>
      )}
    </Press>
  );
}

/* ---------- Collapsed lanes (docs/design.md 7.1) ---------- */

const same = (a: string[], b: string[]) => [...a].sort().join("\0") === [...b].sort().join("\0");
// Collapsed lanes, kept in their own settings document (apm-view), so the Settings form never conflicts with them.
// The toggle shows at once and one save at a time writes the latest choice (3 tries on a lost race).
export function useCollapsed() {
  const store = useSettings(apmView);
  const saved = store.status === "ready" ? store.values.collapsed : null;
  const [want, setWant] = useState<string[] | null>(null);
  const [settled, setSettled] = useState(0);
  const [saving, setSaving] = useState(false); // a save is in flight: keep `want`, it may differ from what that save writes
  const busy = useRef(false);
  const tries = useRef(0);
  const revision = store.status === "ready" ? store.revision : null;
  // Once the saved value matches the wanted one and no save is in flight, drop `want` so later changes of the saved value show (adjusted during render).
  if (want && !saving && store.status === "ready" && same(want, store.values.collapsed)) setWant(null);
  useEffect(() => {
    if (!want || store.status !== "ready" || busy.current) return;
    if (same(want, store.values.collapsed)) return;
    if (tries.current >= 3) return;
    busy.current = true;
    tries.current += 1;
    setSaving(true);
    void store.save({ collapsed: want }, store.revision)
      .then((ok) => (ok ? undefined : store.reload()))
      .catch(() => undefined)
      .finally(() => { busy.current = false; setSaving(false); setSettled((n) => n + 1); });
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

/* ---------- The APM view (9.2) ---------- */

export function ApmView(p: { repos: string[]; repo: string; onRepo(r: string): void; onSettings(repo: string): void; openAgent?: (agentId: string) => void; onOpenReviews(): void; openRun?: { run: string; nonce: number } | null; onConsumeOpenRun?(): void }) {
  const { c, compact } = useUi();
  const toast = useToast();
  const [picking, setPicking] = useState(false);
  const repo = p.repos.includes(p.repo) ? p.repo : p.repos[0];
  return (
    <View style={{ flex: 1 }}>
      {p.repos.length > 1 ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: compact ? 12 : 24, paddingTop: compact ? 12 : 16, paddingBottom: compact ? 4 : 8, width: "100%", maxWidth: 1120 + 48, alignSelf: "center" }}>
          <Press accessibilityRole="button" accessibilityLabel={`Repository: ${repo}. Change`} onPress={() => setPicking(true)}
            style={{ minHeight: compact ? 44 : 32, paddingHorizontal: 10, borderRadius: 6, borderWidth: 1, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>{repo}</Text>
            <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
          </Press>
        </View>
      ) : null}
      <StatusTab key={repo} repo={repo} toast={toast} openAgent={p.openAgent} onSettings={() => p.onSettings(repo)} onOpenReviews={p.onOpenReviews} openRun={p.openRun} onConsumeOpenRun={p.onConsumeOpenRun} />
      <Sheet title="Repository" open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: 8 }}>
        {p.repos.map((r) => <PickRow key={r} label={r} current={r === repo} onPress={() => { setPicking(false); p.onRepo(r); }} />)}
      </Sheet>
    </View>
  );
}

/* ---------- Status tab (9.3) ---------- */

function StatusTab(p: { repo: string; toast: ToastApi; openAgent?: (agentId: string) => void; onSettings(): void; onOpenReviews(): void; openRun?: { run: string; nonce: number } | null; onConsumeOpenRun?(): void }) {
  const { compact } = useUi();
  const status = useEngineStatus(p.repo);
  const box = useFeed<Inbox>(inbox as never, p.repo);
  const runs = useFeed<{ runs: RunRow[]; error: string | null }>(runsFeed as never, p.repo);
  const runtime = useFeed<{ entries: RuntimeEntry[]; error: string | null }>(runtimeFeed as never, p.repo);
  const a = useAct(p.toast);
  const [sheet, setSheet] = useState<RunRow | null>(null);
  // An open-run request (a nonce) opens its run's sheet once the run is in the list, then tells the parent it was consumed.
  const [openedNonce, setOpenedNonce] = useState(0);
  const wanted = p.openRun && p.openRun.nonce !== openedNonce ? runs.data?.runs.find((r) => r.run === p.openRun!.run) : undefined;
  if (wanted && p.openRun) {
    setOpenedNonce(p.openRun.nonce);
    setSheet(wanted);
  }
  useEffect(() => {
    if (p.openRun && p.openRun.nonce === openedNonce) p.onConsumeOpenRun?.();
  }, [p.openRun, openedNonce, p.onConsumeOpenRun]); // eslint-disable-line react-hooks/exhaustive-deps -- p itself changes every render; its used fields are listed
  const me = useMe();
  const lost = status.state.status === "error" && !status.data;
  const waits = <WaitsOnYou repo={p.repo} data={box.data} status={status.data} a={a} openAgent={p.openAgent} onOpenReviews={p.onOpenReviews} />;
  const queue = <MergeQueuePanel repo={p.repo} inbox={box.data} />;
  const runsPanel = <Runs data={runs.data?.runs ?? null} me={me} onOpen={setSheet} />;
  const promoted = <Promotions repo={p.repo} items={status.data?.panel?.promotions ?? null} />;
  const engine = <Header repo={p.repo} data={status.data} runs={runs.data?.runs ?? null} a={a} openAgent={p.openAgent} onSettings={p.onSettings} />;
  const side = (
    <>
      <Capacity data={status.data} onSettings={p.onSettings} />
      <Providers data={status.data} repo={p.repo} a={a} />
      <Runtime repo={p.repo} entries={runtime.data?.entries ?? null} error={runtime.data?.error ?? null} a={a} />
      <OverseerSays narrative={status.data?.panel?.narrative ?? null} facts={status.data?.panel?.watch?.facts ?? []} />
      <RecentActivity repo={p.repo} />
    </>
  );
  const gap = compact ? space[4] : space[5];
  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: compact ? space[3] : space[6], paddingTop: space[2], paddingBottom: space[7] }}>
      <View style={{ width: "100%", maxWidth: 1120, alignSelf: "center", gap }}>
        {lost ? <Banner text={`Couldn't read the APM status: ${msg(status.state.status === "error" ? status.state.error : "")}`} /> : null}
        <EngineBanners data={status.data} a={a} />
        {compact ? <View style={{ gap }}>{waits}{engine}{queue}{runsPanel}{promoted}{side}</View> : (
          <View style={{ flexDirection: "row", gap: space[5], alignItems: "flex-start" }}>
            <View style={{ flex: 1, gap, minWidth: 0 }}>{waits}{queue}{runsPanel}{promoted}</View>
            <View style={{ width: 340, gap, flexShrink: 0 }}>{engine}{side}</View>
          </View>
        )}
      </View>
      <RunSheet repo={p.repo} run={sheet} me={me} a={a} toast={p.toast} openAgent={p.openAgent} onClose={() => setSheet(null)} />
    </ScrollView>
  );
}

// A panel title; a numeric count eases to its new value and never animates on mount.
function Title({ text, count, right }: { text: string; count?: number | string; right?: ReactNode }) {
  const { c } = useUi();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], minHeight: 28 }}>
      <Text accessibilityRole="header" style={{ fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{text}</Text>
      {typeof count === "number" ? <CountText value={count} /> : count !== undefined ? <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{count}</Text> : null}
      <View style={{ flex: 1 }} />
      {right}
    </View>
  );
}
function CountText({ value }: { value: number }) {
  const { c, reduceMotion } = useUi();
  const shown = useAnimatedNumber(value, reduceMotion);
  return <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{shown}</Text>;
}
function Group({ children, outline }: { children: ReactNode; outline?: string }) {
  const { c } = useUi();
  return <View style={{ backgroundColor: c.surface1, borderRadius: radius.panel, borderWidth: 1, borderColor: outline ?? c.border, overflow: "hidden" }}>{children}</View>;
}
// The one row anatomy of every panel: icon, then title (with a tag) and meta on the left, actions on the right (under the text
// on compact). `children` is extra content under the line (a meter, a body); a row without icon or title is just a padded box.
function Row({ children, first, onPress, label, role = "button", checked, icon, iconColor, title, strike, tag, tagColor, meta, metaColor, right }: {
  children?: ReactNode; first?: boolean; onPress?(): void; label?: string; role?: "button" | "checkbox"; checked?: boolean;
  icon?: string; iconColor?: string; title?: ReactNode; strike?: boolean; tag?: string; tagColor?: string; meta?: string; metaColor?: string; right?: ReactNode;
}) {
  const { c, compact } = useUi();
  const style = { paddingHorizontal: space[4], paddingVertical: space[3], gap: space[2], borderTopWidth: first ? 0 : 1, borderColor: c.border, minHeight: compact ? 48 : 44 } as const;
  const line = icon || title !== undefined || right ? (
    <View style={{ flexDirection: compact && right ? "column" : "row", alignItems: compact && right ? "stretch" : "center", gap: space[2] }}>
      <View style={{ flex: compact && right ? undefined : 1, flexDirection: "row", gap: space[3], minWidth: 0 }}>
        {icon ? <View style={{ paddingTop: 2 }}><Icon name={icon} size={16} color={iconColor ?? c.foregroundMuted} /></View> : null}
        <View style={{ flex: 1, gap: space[1], minWidth: 0 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
            {typeof title === "string"
              ? <Text numberOfLines={2} style={{ flexShrink: 1, fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: strike ? c.foregroundMuted : c.foreground, textDecorationLine: strike ? "line-through" : "none" }}>{title}</Text>
              : title}
            {tag ? <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, fontWeight: "500", color: tagColor ?? c.foregroundMuted }}>{tag}</Text> : null}
          </View>
          {meta ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: metaColor ?? c.foregroundMuted }}>{meta}</Text> : null}
        </View>
      </View>
      {right ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], paddingLeft: compact && icon ? space[7] - space[1] : 0 }}>{right}</View> : null}
    </View>
  ) : null;
  const body = <>{line}{children}</>;
  if (!onPress) return <View style={style}>{body}</View>;
  return (
    <Press accessibilityRole={role} accessibilityLabel={label} accessibilityState={checked === undefined ? undefined : { checked }} onPress={onPress}
      style={style}>{body}</Press>
  );
}
const Meta = ({ text }: { text: string }) => {
  const { c } = useUi();
  return <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{text}</Text>;
};

// Banners above the columns: the engine's error and every failed preflight check (with its copyable fix).
function EngineBanners({ data, a }: { data: EngineStatus | null; a: Act }) {
  const { c, compact } = useUi();
  const now = useNow(1000);
  if (!data) return null;
  const h = engineHeader(data, now);
  const failed = data.panel?.preflight?.failed ?? [];
  return (
    <>
      {h.state === "error" ? <Banner text={h.line} /> : null}
      {failed.map((f) => (
        <View key={f.id} accessibilityRole="alert" style={{ borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.card, paddingHorizontal: space[3], paddingVertical: space[2], gap: space[2], flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center" }}>
          <View style={{ flexDirection: "row", gap: space[2], alignItems: "center", flex: compact ? undefined : 1 }}>
            <Icon name="TriangleAlert" size={16} color={c.statusWarning} />
            <Text style={{ flexShrink: 1, fontSize: type.body.fontSize, color: c.foreground }}>Preflight: {f.detail}</Text>
          </View>
          {f.fix ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[1], backgroundColor: c.surface2, borderRadius: radius.control, paddingLeft: space[2], flexShrink: 1 }}>
              <Text selectable numberOfLines={2} style={{ flexShrink: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{f.fix}</Text>
              <IconButton icon="Copy" label="Copy the fix" onPress={() => void copyText(f.fix!).then(() => a.act("copy", async () => ({}), "Copied"))} />
            </View>
          ) : null}
        </View>
      ))}
    </>
  );
}

// The Engine panel: state pill, key-value rows (detail, host, GitHub, profile) and the state's actions, plus its sheets.
function Header(p: { repo: string; data: EngineStatus | null; runs: RunRow[] | null; a: Act; openAgent?: (agentId: string) => void; onSettings(): void }) {
  const { c } = useUi();
  const tick = useRpc(engineTickNow);
  const pause = useRpc(providerPause);
  const start = useRpc(overseerStart);
  const [setup, setSetup] = useState(false);
  const [menu, setMenu] = useState<"closed" | "menu" | "no-new" | "drain" | "stop" | "resume">("closed");
  const [reason, setReason] = useState("");
  const [autoResumeOnQuota, setAutoResumeOnQuota] = useState(true);
  const [dropped, setDropped] = useState<Record<string, boolean>>({});
  const now = useNow(1000);
  if (!p.data) return <Skeleton h={72} r={radius.panel} />;
  const h = engineHeader(p.data, now);
  const s = ENGINE[h.state];
  const prof = p.data.panel?.profile;
  const agentId = p.data.panel?.overseer?.agentId;
  const busy = p.a.busy;
  const allPause = p.data.pauses.find((e) => !e.provider && !e.expired) ?? null;
  const stoppedRuns = allPause?.stopped ?? [];
  const runsLoading = p.runs === null;
  const liveRuns = (p.runs ?? []).filter(canCancel);
  const liveCount = runsLoading ? p.data.counts.runs : liveRuns.length;
  const isOffOrDraining = Boolean(allPause);
  const canControl = h.state === "running" || h.state === "quota" || h.state === "paused" || h.state === "overseer-missing" || isOffOrDraining;
  const openControl = () => {
    setReason("");
    setAutoResumeOnQuota(true);
    setDropped({});
    setMenu("menu");
  };
  const closeControl = () => {
    setMenu("closed");
    setReason("");
    setAutoResumeOnQuota(true);
    setDropped({});
  };
  const actions: ReactNode[] = [];
  if (canControl) {
    const label = h.state === "no-new" ? "No new work" : h.state === "draining" ? "Draining" : isOffOrDraining ? "Resume" : "Turn off";
    actions.push(
      <Btn key="engine-ctl" kind="secondary" iconRight="ChevronDown" label={label} a11y="Engine on/off menu" expanded={menu !== "closed"} disabled={!!busy} onPress={openControl} />,
    );
  }
  if (h.state === "error") actions.push(<Btn key="retry" kind="secondary" label="Retry now" a11y="Tick the engine now" disabled={!!busy} onPress={() => void p.a.act("tick", () => tick({ repo: p.repo }))} />);
  if (h.state === "overseer-missing") actions.push(<Btn key="start" kind="accent" label="Start overseer" a11y="Start the overseer agent" disabled={!!busy} onPress={() => void p.a.act("start", () => start({ repo: p.repo }))} />);
  if (h.state === "unset") actions.push(<Btn key="setup" kind="secondary" label="Set up" a11y="How to set up APM here" onPress={() => setSetup(true)} />);
  if (agentId && p.openAgent && h.state !== "overseer-missing") actions.push(<Btn key="open" kind="quiet" label="Open overseer" a11y="Open the overseer's conversation" onPress={() => p.openAgent!(agentId)} />);
  const host =p.data.panel?.health?.host;
  const rl = p.data.panel?.health?.rateLimit;
  const rlBackoff = p.data.panel?.health?.rateLimitBackoff;
  const rlLimited = Boolean(rlBackoff?.until && Date.parse(rlBackoff.until) > now);
  const rlText = rlLimited
    ? `GitHub rate limited until ${new Date(rlBackoff!.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    : rl
      ? `GitHub ${rl.remaining}/${rl.limit}${rl.identity ? ` (${rl.identity})` : ""}${rl.resetAt ? ` · resets ${new Date(rl.resetAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""}`
      : null;
  const keptCount = stoppedRuns.filter((r) => !dropped[r.run]).length;
  const runNoNew = () => {
    const r = reason.trim() || undefined;
    void p.a.act("no-new", () => pause({ repo: p.repo, pause: true, noNew: true, autoResumeOnQuota, reason: r })).then((ok) => ok && closeControl());
  };
  const runDrain = () => {
    const r = reason.trim() || undefined;
    void p.a.act("drain", () => pause({ repo: p.repo, pause: true, autoResumeOnQuota, reason: r })).then((ok) => ok && closeControl());
  };
  const runStopNow = () => {
    const r = reason.trim() || undefined;
    void p.a.act("stop-now", () => pause({ repo: p.repo, pause: true, now: true, autoResumeOnQuota, reason: r })).then((ok) => ok && closeControl());
  };
  const runResume = (dropAll = false) => {
    const dropIds = dropAll ? stoppedRuns.map((r) => r.run) : stoppedRuns.filter((r) => dropped[r.run]).map((r) => r.run);
    const restartStopped = stoppedRuns.length > 0 ? !dropAll && keptCount > 0 : undefined;
    void p.a.act("resume", () => pause({ repo: p.repo, pause: false, restartStopped, dropRuns: restartStopped ? dropIds : undefined })).then((ok) => ok && closeControl());
  };
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Engine" right={
        <View accessibilityLabel={`Engine state: ${s.word}`} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
          <Icon name={s.icon} size={14} color={c[s.color]} />
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c[s.color] }}>{s.word}</Text>
        </View>} />
      <Group>
        <Row first icon="Info" title={<Text selectable style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{h.line}</Text>} />
        {host ? <Row icon="Server" title="Host" meta={host} /> : null}
        {rlText ? <Row icon="Github" iconColor={rlLimited ? c.statusDanger : undefined} title="GitHub" meta={rlText.replace(/^GitHub /, "")} metaColor={rlLimited ? c.statusDanger : undefined} /> : null}
        {prof ? (
          <Row onPress={p.onSettings} label={`Profile ${prof.name ?? "none"}, ${plural(prof.overrides, "override")}. Open Settings`} icon="SlidersHorizontal" title="Profile"
            meta={`${prof.name ?? "no profile"}${prof.overrides ? ` · ${plural(prof.overrides, "override")}` : ""}`} metaColor={prof.overrides ? c.statusWarning : undefined} />
        ) : null}
        {actions.length ? <Row><View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>{actions}</View></Row> : null}
      </Group>
      <Sheet title={menu === "stop" ? "Stop now (hard off)" : menu === "drain" ? "Drain (graceful off)" : menu === "no-new" ? "Finish in-flight (no new work)" : menu === "resume" ? "Resume engine" : "Engine control"} open={menu !== "closed"} onOpenChange={(o) => { if (!o) closeControl(); }} contentContainerStyle={{ gap: 12 }}>
        {menu === "menu" ? (
          <View style={{ gap: 8 }}>
            {!isOffOrDraining ? (
              <PickRow label="Finish in-flight (no new work)" current={false} onPress={() => setMenu("no-new")}
                detail={<Text style={{ fontSize: 12, color: c.foregroundMuted }}>in-flight PRs finish</Text>} />
            ) : null}
            {!isOffOrDraining || allPause?.noNew ? (
              <PickRow label="Drain (graceful off)" current={false} onPress={() => setMenu("drain")}
                detail={<Text style={{ fontSize: 12, color: c.foregroundMuted }}>live runs finish</Text>} />
            ) : null}
            {!allPause?.hard && !(isOffOrDraining && !allPause?.noNew && liveCount === 0) ? (
              <PickRow label="Stop now (hard off)" current={false} onPress={() => setMenu("stop")}
                detail={<Text style={{ fontSize: 12, color: c.statusDanger }}>{liveCount ? `stops ${plural(liveCount, "run")}` : "stops engine"}</Text>} />
            ) : null}
            {isOffOrDraining ? (
              <PickRow label="Resume" current={false}
                onPress={() => (stoppedRuns.length ? setMenu("resume") : runResume(false))}
                detail={stoppedRuns.length ? <Text style={{ fontSize: 12, color: c.foregroundMuted }}>{plural(stoppedRuns.length, "stopped run")}</Text> : undefined} />
            ) : null}
          </View>
        ) : null}
        {menu === "no-new" ? (
          <View style={{ gap: 12 }}>
            <Text style={{ fontSize: 13, color: c.foreground }}>
              No new issues will be picked from PendingPick or Backlog. In-flight issues and open PRs continue through revise, verify and land.
            </Text>
            <TextInput defaultValue={reason} onChangeText={setReason} placeholder="Reason (optional, e.g. winding down for release)" accessibilityLabel="Finish in-flight reason" />
            <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: autoResumeOnQuota }} onPress={() => setAutoResumeOnQuota((v) => !v)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name={autoResumeOnQuota ? "SquareCheck" : "Square"} size={16} color={autoResumeOnQuota ? c.accent : c.foregroundMuted} />
              <Text style={{ fontSize: 13, color: c.foreground }}>Resume automatically when quota recovers</Text>
            </Pressable>
            <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
              <Btn kind="quiet" label="Back" a11y="Back to menu" onPress={() => setMenu("menu")} />
              <Btn kind="primary" label="Finish in-flight" a11y="Stop taking new work and finish in-flight" disabled={!!busy} onPress={runNoNew} />
            </View>
          </View>
        ) : null}
        {menu === "drain" ? (
          <View style={{ gap: 12 }}>
            <Text style={{ fontSize: 13, color: c.foreground }}>
              No new agents will start. {liveCount ? `${plural(liveCount, "live run")} will finish and report, and nothing their reports route to will start.` : "No live runs are active; the engine will go off immediately."}
            </Text>
            <TextInput defaultValue={reason} onChangeText={setReason} placeholder="Reason (optional, e.g. before release)" accessibilityLabel="Drain reason" />
            <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: autoResumeOnQuota }} onPress={() => setAutoResumeOnQuota((v) => !v)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name={autoResumeOnQuota ? "SquareCheck" : "Square"} size={16} color={autoResumeOnQuota ? c.accent : c.foregroundMuted} />
              <Text style={{ fontSize: 13, color: c.foreground }}>Resume automatically when quota recovers</Text>
            </Pressable>
            <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
              <Btn kind="quiet" label="Back" a11y="Back to menu" onPress={() => setMenu("menu")} />
              <Btn kind="primary" label="Drain" a11y="Drain repository engine" disabled={!!busy} onPress={runDrain} />
            </View>
          </View>
        ) : null}
        {menu === "stop" ? (
          <View style={{ gap: 12 }}>
            <Text style={{ fontSize: 13, color: c.foreground }}>
              {runsLoading && liveCount > 0
                ? `Loading ${plural(liveCount, "live agent")}… Stop now is enabled once the list loads.`
                : liveCount
                  ? `Stop and archive ${plural(liveCount, "live agent")} immediately. Worktrees, branches, PRs and queued jobs are kept.`
                  : "No live agents are running. The engine will turn off and keep queued jobs."}
            </Text>
            {liveRuns.length ? (
              <Group>
                {liveRuns.map((r, i) => (
                  <Row key={r.run} first={i === 0}>
                    <Text style={{ fontSize: 13, fontWeight: "600", color: c.foreground }}>
                      {r.role} {refText(r.ref, r.role)}
                    </Text>
                    <Meta text={[r.run, r.provider, r.state].filter(Boolean).join(" · ")} />
                  </Row>
                ))}
              </Group>
            ) : null}
            <TextInput defaultValue={reason} onChangeText={setReason} placeholder="Reason (optional, e.g. release freeze)" accessibilityLabel="Stop now reason" />
            <Pressable accessibilityRole="checkbox" accessibilityState={{ checked: autoResumeOnQuota }} onPress={() => setAutoResumeOnQuota((v) => !v)}
              style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name={autoResumeOnQuota ? "SquareCheck" : "Square"} size={16} color={autoResumeOnQuota ? c.accent : c.foregroundMuted} />
              <Text style={{ fontSize: 13, color: c.foreground }}>Resume automatically when quota recovers</Text>
            </Pressable>
            <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
              <Btn kind="quiet" label="Back" a11y="Back to menu" onPress={() => setMenu("menu")} />
              <Btn kind="accent" label="Stop now" a11y="Confirm stop now" disabled={!!busy || (runsLoading && liveCount > 0)} onPress={runStopNow} />
            </View>
          </View>
        ) : null}
        {menu === "resume" ? (
          <View style={{ gap: 12 }}>
            {!isOffOrDraining ? (
              <>
                <Text style={{ fontSize: 13, color: c.foregroundMuted }}>The engine is already running.</Text>
                <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
                  <Btn kind="secondary" label="Close" a11y="Close engine control" onPress={closeControl} />
                </View>
              </>
            ) : !stoppedRuns.length ? (
              <>
                <Text style={{ fontSize: 13, color: c.foregroundMuted }}>No stopped runs to restart.</Text>
                <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
                  <Btn kind="primary" label="Resume" a11y="Resume engine" disabled={!!busy} onPress={() => runResume(false)} />
                </View>
              </>
            ) : (
              <>
                <Text style={{ fontSize: 13, color: c.foreground }}>
                  Checked runs will be queued again as continuations on their existing branches. Uncheck any run to drop it.
                </Text>
                <Group>
                  {stoppedRuns.map((r, i) => {
                    const keep = !dropped[r.run];
                    return (
                      <Row key={r.run} first={i === 0} role="checkbox" checked={keep}
                        label={`${r.role} ${refText({ issue: r.issue, pr: r.pr }, r.role)} (${keep ? "will continue" : "dropped"})`}
                        onPress={() => setDropped((cur) => ({ ...cur, [r.run]: !cur[r.run] }))}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                          <Icon name={keep ? "CheckSquare" : "Square"} size={16} color={keep ? c.foreground : c.foregroundMuted} />
                          <Text style={{ fontSize: 13, fontWeight: "600", color: keep ? c.foreground : c.foregroundMuted }}>
                            {r.role}{r.phase ? ` (${r.phase})` : ""} · {refText({ issue: r.issue, pr: r.pr }, r.role)}
                          </Text>
                        </View>
                        <Meta text={[r.run, r.provider, keep ? "will continue" : "dropped"].filter(Boolean).join(" · ")} />
                      </Row>
                    );
                  })}
                </Group>
                <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end", flexWrap: "wrap" }}>
                  <Btn kind="quiet" label="Drop all & resume" a11y="Resume without restarting stopped runs" disabled={!!busy} onPress={() => runResume(true)} />
                  <Btn kind="primary" label={keptCount ? `Resume & restart ${keptCount}` : "Resume"} a11y="Resume engine" disabled={!!busy} onPress={() => runResume(false)} />
                </View>
              </>
            )}
          </View>
        ) : null}
      </Sheet>
      <Sheet title="Set up APM here" open={setup} onOpenChange={setSetup} contentContainerStyle={{ gap: 12 }}>
        <Text style={{ fontSize: 13, color: c.foreground }}>
          {p.data.host?.checkout ? `The engine has not ticked in ${p.repo} yet. Run setup in its checkout:` : `This host has no checkout of ${p.repo}. Open one as a Paseo workspace, then run setup in it:`}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", backgroundColor: c.surface2, borderRadius: 6, paddingLeft: 8 }}>
          <Text selectable style={{ flex: 1, fontFamily: MONO, fontSize: 12, color: c.foreground }}>apm-flow setup</Text>
          <IconButton icon="Copy" label="Copy command" onPress={() => void copyText("apm-flow setup")} />
        </View>
      </Sheet>
    </View>
  );
}

// Card titles per decision kind; the question stays as the body sentence.
const KIND_TITLES: Record<string, string> = { "implementer-handoff": "Move to another model", stalled: "Stalled" };

// Waits on you (9.3.1): the lead element. Every row has an icon, one sentence and its action.
function WaitsOnYou(p: { repo: string; data: Inbox | null; status: EngineStatus | null; a: Act; openAgent?: (agentId: string) => void; onOpenReviews(): void }) {
  const { c, compact } = useUi();
  const decide = useRpc(decideRpc);
  const respond = useRpc(permissionRespond);
  const tick = useRpc(engineTickNow);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [confirmDrop, setConfirmDrop] = useState<string | null>(null);
  const now = useNow(1000);
  if (!p.data) return <View style={{ gap: space[2] }}><Title text="Waits on you" /><Skeleton h={88} r={radius.panel} /></View>;
  const items = inboxItems(p.data);
  const shown = compact && !more ? items.slice(0, 2) : items;
  const verifier = p.status?.panel?.capacity.find((x) => x.role === "verifier");
  const full = !!verifier && verifier.active >= verifier.max;
  const busy = p.a.busy;
  const strong = (t: string) => <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{t}</Text>;
  const actions = (children: ReactNode) => <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], paddingLeft: space[7] - space[1] }}>{children}</View>;
  const row = (it: InboxItem, i: number) => {
    if (it.kind === "permission") {
      const q = it.ask;
      const who = `${refText(q.ref, q.role)} ${q.role}`;
      const always = confirm === it.key;
      return (
        <Row key={it.key} first={i === 0} icon="ShieldQuestion" iconColor={c.statusDanger}
          title={<>{strong(`${who} asks to run`)}{q.subject ? <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground, backgroundColor: c.surface2, borderRadius: 4, paddingHorizontal: 4 }}>{q.subject}</Text> : null}</>}
          meta={[q.provider, q.model, q.at ? `waiting ${ago(q.at, now).replace(" ago", "")}` : null, q.rule ? `rule ${q.rule}` : null].filter(Boolean).join(" · ")}>
          {actions(<>
            <Btn kind="danger" label="Deny" a11y={`Deny: ${q.subject}`} disabled={!!busy} onPress={() => void p.a.act(it.key, () => respond({ repo: p.repo, run: q.run, request: q.request, answer: "deny" }), "Denied")} />
            <Btn kind="secondary" label="Allow once" a11y={`Allow once: ${q.subject}`} disabled={!!busy} onPress={() => void p.a.act(it.key, () => respond({ repo: p.repo, run: q.run, request: q.request, answer: "once" }), "Allowed once")} />
            {/* A script-like command has no pattern worth remembering: only Deny and Allow once. */}
            {q.pattern === null ? null : (
              <Btn kind={always ? "accent" : "secondary"} label={always ? `Allow ${q.pattern ?? q.subject} in all profiles` : "Always allow"} a11y={always ? `Confirm: always allow ${q.pattern} for the ${q.role} in all profiles` : `Always allow: ${q.pattern}`} disabled={!!busy}
                onPress={() => {
                  if (!always) return setConfirm(it.key);
                  setConfirm(null);
                  void p.a.act(it.key, () => respond({ repo: p.repo, run: q.run, request: q.request, answer: "always" }), `Allowed for ${q.role} in all profiles`);
                }} />
            )}
            {always ? <Btn kind="quiet" label="Cancel" a11y="Cancel" onPress={() => setConfirm(null)} /> : null}
          </>)}
        </Row>
      );
    }
    if (it.kind === "decision") {
      const d = it.decision;
      const f = d.facts;
      const facts = f ? [`original ${f.original ?? "-"}`, `proposed ${f.proposed ?? "-"}`, `quota ${f.quota ?? "unknown"}`].join(" · ") : null;
      const rec = d.recommendation;
      // One primary button (the overseer's recommendation when it made one) plus an "Other actions" menu.
      // Giving the work up is never the one-click answer: it sits under Other actions and asks to confirm.
      const primary = (rec && rec.option !== "drop" && d.options.find((o) => o.id === rec.option)) || d.options[0];
      const rest = d.options.filter((o) => o !== primary);
      const menuOpen = openMenu === it.key;
      return (
        <Row key={it.key} first={i === 0} icon={d.maintainerOnly ? "ShieldAlert" : "CircleHelp"} iconColor={d.maintainerOnly ? c.statusWarning : c.foreground}
          title={strong(KIND_TITLES[d.kind] ?? "Decision")}
          meta={[`decision ${d.id}`, d.maintainerOnly ? "maintainer only" : null, ago(d.at, now)].filter(Boolean).join(" · ")}>
          <View style={{ paddingLeft: space[7] - space[1], gap: 2 }}>
            <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{d.question}</Text>
            {facts ? <Meta text={facts} /> : null}
            {rec ? <Meta text={`Overseer recommends ${rec.option}: ${rec.why}`} /> : null}
            {d.options.map((o) => <Meta key={o.id} text={`${o.label}${o.maintainerOnly && !d.maintainerOnly ? " (yours only)" : ""}: ${o.effect}`} />)}
          </View>
          {actions(<>
            {primary ? <Btn kind="accent" label={primary.label} a11y={`Answer ${d.id}: ${primary.label}`} disabled={!!busy}
              onPress={() => void p.a.act(it.key, () => decide({ repo: p.repo, id: d.id, option: primary.id }), `${d.id}: ${primary.label}`)} /> : null}
            {rest.length ? <Btn kind="secondary" label={menuOpen ? "Close" : "Other actions"} a11y={`Other actions for ${d.id}`} onPress={() => setOpenMenu(menuOpen ? null : it.key)} /> : null}
            {d.agentId && p.openAgent ? <Btn kind="quiet" label="Open chat" a11y={`Open chat for ${d.id}`} onPress={() => p.openAgent!(d.agentId!)} /> : null}
          </>)}
          {menuOpen ? actions(<>
            {rest.map((o) => o.id === "drop" && confirmDrop !== d.id
              ? <Btn key={o.id} kind="quiet" label={o.label} a11y={`Answer ${d.id}: ${o.label}`} disabled={!!busy} onPress={() => setConfirmDrop(d.id)} />
              : o.id === "drop"
                ? <Btn key={o.id} kind="danger" label={`${o.label}: close and release everything`} a11y={`Confirm ${d.id}: ${o.label}`} disabled={!!busy}
                  onPress={() => void p.a.act(it.key, () => decide({ repo: p.repo, id: d.id, option: o.id }), `${d.id}: ${o.label}`)} />
                : <Btn key={o.id} kind="secondary" label={o.label} a11y={`Answer ${d.id}: ${o.label}`} disabled={!!busy}
                  onPress={() => void p.a.act(it.key, () => decide({ repo: p.repo, id: d.id, option: o.id }), `${d.id}: ${o.label}`)} />)}
          </>) : null}
        </Row>
      );
    }
    if (it.kind === "mergeHold") {
      const e = it.entry;
      return (
        <Row key={it.key} first={i === 0} icon="GitMerge" iconColor={c.statusWarning} title={strong(holdTitle(e))} meta={holdMeta(e)}
          right={<Btn kind="quiet" label="Open in Reviews" a11y={`Open PR #${e.pr} in Reviews`} onPress={p.onOpenReviews} />} />
      );
    }
    if (it.kind === "noVerdict") {
      return (
        <Row key={it.key} first={i === 0} icon="CircleDashed" title={strong(`PR #${it.pr} has no verdict and no verifier`)}
          meta={[it.waiting ? `Verifier queued: ${it.waiting}` : "The engine starts one at the next free slot", verifier ? `verifier ${verifier.active}/${verifier.max} busy` : null, it.since ? ago(it.since, now) : null].filter(Boolean).join(" · ")}
          right={<Btn kind="secondary" label="Start now" a11y={full ? "Every verifier slot is busy; the engine starts it at the next free slot" : `Start a verifier for PR #${it.pr} now`} disabled={!!busy || full}
            onPress={() => void p.a.act(it.key, () => tick({ repo: p.repo }), `The engine starts a verifier for PR #${it.pr} at its next tick`)} />} />
      );
    }
    return (
      <Row key={it.key} first={i === 0} icon="Eye" title={strong(`PR #${it.pr} Verdict:Pass${it.head ? ` at ${it.head}` : ""}`)} meta={`${it.title ? `${it.title} · ` : ""}waits for your approval`}
        right={<Btn kind="quiet" label="Open in Reviews" a11y={`Open PR #${it.pr} in Reviews`} onPress={p.onOpenReviews} />} />
    );
  };
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Waits on you" count={items.length} />
      {p.data.error ? <InlineError text={`Couldn't read what waits: ${p.data.error}`} /> : null}
      {!items.length ? <Empty title="All clear" icon="Check" iconColor={c.statusSuccess} /> : (
        <Group>
          {shown.map(row)}
          {shown.length < items.length ? (
            <Row onPress={() => setMore(true)} label="Show every item">
              <Meta text={`${items.length - shown.length} more · ${items.slice(shown.length).map((x) => (x.kind === "noVerdict" ? `PR #${x.pr} no verdict` : x.kind === "mergeHold" ? `PR #${x.entry.pr} held` : x.kind === "review" ? `PR #${x.pr} to approve` : x.kind === "decision" ? x.decision.id : "permission")).join(", ")}`} />
            </Row>
          ) : null}
        </Group>
      )}
    </View>
  );
}

// The run state pill: word plus icon; waiting and running take client/tint.ts families. The frame keeps its place when the state
// changes: its tone eases to the new one and the old text and icon cross-fade into the new (instant under reduce motion). The
// accessible label names the new state at once.
type PillLook = { word: string; icon: string; fg: string; dot: string; border: string; bg: string };
function usePillLook(state: string, run?: RunRow | null): PillLook {
  const { c, base } = useUi();
  const pill = runPill(state, run);
  const tone = pill.family ? cachedTone(base, stateFamily(pill.family)) : null;
  const fg = pill.outline ? c[pill.outline] : tone ? c.foreground : c.foregroundMuted;
  return { word: pill.word, icon: pill.icon, fg, dot: tone ? tone.dot : fg, border: pill.outline ? c[pill.outline] : tone ? tone.border : "transparent", bg: tone ? tone.chip : pill.outline ? c.surface0 : c.surface2 };
}
const pillSame = (a: PillLook, b: PillLook) => a.word === b.word && a.icon === b.icon && a.fg === b.fg && a.dot === b.dot && a.border === b.border && a.bg === b.bg;
function PillContent({ look }: { look: PillLook }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
      <Icon name={look.icon} size={12} color={look.dot} />
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: look.fg }}>{look.word}</Text>
    </View>
  );
}
export function StatePill({ state, run }: { state: string; run?: RunRow | null }) {
  const { reduceMotion } = useUi();
  const look = usePillLook(state, run);
  const [shown, setShown] = useState<{ cur: PillLook; prev: PillLook | null }>({ cur: look, prev: null });
  const t = useAnimatedValue(1);
  if (!pillSame(shown.cur, look)) setShown({ cur: look, prev: reduceMotion ? null : shown.cur });
  const moving = shown.prev !== null;
  useLayoutEffect(() => {
    if (!moving) return;
    t.setValue(0); // before paint, so the new state never shows at full opacity for a frame
    Animated.timing(t, { toValue: 1, duration: exitMs("glide"), useNativeDriver: false }).start(({ finished }) => finished && setShown((s) => ({ ...s, prev: null })));
    return () => t.stopAnimation();
  }, [shown.cur, moving, t]);
  const { cur, prev } = shown;
  const from = prev ?? cur;
  return (
    <Animated.View accessible accessibilityLabel={`State: ${look.word}`} style={{ alignSelf: "flex-start", height: 24, paddingHorizontal: space[2], borderRadius: radius.control - 4, borderWidth: 1, justifyContent: "center",
      borderColor: t.interpolate({ inputRange: [0, 1], outputRange: [from.border, cur.border] }), backgroundColor: t.interpolate({ inputRange: [0, 1], outputRange: [from.bg, cur.bg] }) }}>
      <View>
        <Animated.View style={{ opacity: prev ? t : 1 }}><PillContent look={cur} /></Animated.View>
        {prev ? (
          // The old copy is hidden from assistive tech. A zero-height twin keeps the frame as wide as the wider word while it fades, so it stays in place.
          <>
            <View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none" style={{ height: 0, overflow: "hidden" }}><PillContent look={prev} /></View>
            <Animated.View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
              style={{ position: "absolute", left: 0, top: 0, opacity: t.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) }}><PillContent look={prev} /></Animated.View>
          </>
        ) : null}
      </View>
    </Animated.View>
  );
}

// A provider's initials in a circle, outlined by the run's state (lost runs dashed), as the agent avatars (2.6). Only a running
// run gets the breathing ring (the same RunningRing as the agents), which is static under reduce motion.
function RunAvatar({ r }: { r: RunRow }) {
  const { c } = useUi();
  const name = (r.provider ?? "?").split(":")[0];
  const initials = name === "codebuddy" ? "CB" : name === "claude" ? "CL" : name === "agy" ? "AG" : name === "codex" ? "CX" : name === "opencode" ? "OC" : name === "muse" ? "MU" : name.slice(0, 2).toUpperCase();
  const pill = runPill(r.state);
  const color = pill.outline ? c[pill.outline] : pill.family === "blocked" ? c.statusDanger : pill.family === "working" ? c.statusSuccess : c.border;
  return (
    <View style={{ width: 28, height: 28, margin: space[1] }}>
      {r.state === "running" ? <RunningRing size={28} radius={{ borderTopLeftRadius: 14, borderTopRightRadius: 14, borderBottomLeftRadius: 14, borderBottomRightRadius: 14 }} color={color} /> : null}
      <View style={{ width: 28, height: 28, borderRadius: 14, borderWidth: 1.5, borderStyle: r.state === "lost" ? "dashed" : "solid", borderColor: color, alignItems: "center", justifyContent: "center", backgroundColor: c.surface0 }}>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground }}>{initials}</Text>
      </View>
    </View>
  );
}

const runTitle = (r: RunRow) => `${r.role} · ${refText(r.ref, r.role)}`;
const runSub = (r: RunRow) => r.note ?? r.result?.summary ?? (r.delivery?.lastError ? `no report: ${r.delivery.lastError}` : "");
const runAge = (r: RunRow, now: number) => ago(r.times.started ?? r.times.admitted ?? null, now).replace(" ago", "");

// One run row inside the presence list: it glides in when the feed adds the run and fades out on the exit curve when the feed
// drops it; a leaving row cannot be pressed.
function RunPresence({ leaving, fresh, onGone, onSettled, children }: { leaving: boolean; fresh: boolean; onGone(): void; onSettled(): void; children: ReactNode }) {
  const { reduceMotion } = useUi();
  const style = useRowMotion({ leaving, fresh, reduceMotion, onGone, onSettled });
  return <Animated.View pointerEvents={leaving ? "none" : "auto"} accessibilityElementsHidden={leaving} style={style}>{children}</Animated.View>;
}

// Runs (9.3.2): a table like Stats By role; two-line rows on compact. Only a run the feed adds or drops animates.
function Runs({ data, me, onOpen }: { data: RunRow[] | null; me: string | null; onOpen(r: RunRow): void }) {
  const { c, compact } = useUi();
  const [filter, setFilter] = useState<RunFilter>("active");
  const now = useNow(1000);
  const shown = useMemo(() => (data ? filterRuns(data, filter) : []), [data, filter]);
  const { shown: rows, gone, settled } = usePresence(shown, (r) => r.run, !data, filter);
  if (!data) return <View style={{ gap: space[2] }}><Title text="Runs" /><Skeleton h={132} r={radius.panel} /></View>;
  const count = (f: RunFilter) => filterRuns(data, f).length;
  const label = (f: RunFilter) => (f === "active" ? `Active ${count(f)}` : f === "attention" ? `${compact ? "Attention" : "Needs attention"} ${count(f)}` : compact ? "All" : "All · 24 h");
  const pills = (
    <View style={{ width: compact ? undefined : 400 }}>
      <Segmented<RunFilter> a11y="Show runs" value={filter} onChange={setFilter} options={RUN_FILTERS.map((f): { value: RunFilter; label: string } => ({ value: f, label: label(f) }))} />
    </View>
  );
  const head = (t: string, flex: number) => <Text style={{ flex, fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t}</Text>;
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Runs" count={shown.length} right={compact ? null : pills} />
      {compact ? pills : null}
      {!rows.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{filter === "attention" ? "No run needs attention." : filter === "active" ? "No run is active." : "No runs in the last 24 hours."}</Text> : (
        <Group>
          {compact ? null : (
            <View style={{ flexDirection: "row", gap: space[3], paddingHorizontal: space[4], paddingVertical: space[2], paddingLeft: space[4] + 36 + space[3] }}>
              {head("Run", 3)}{head("Provider", 2)}{head("State", 2)}{head("Age", 1)}{head("Started by", 1.4)}
            </View>
          )}
          {rows.map((e, i) => {
            const r = e.item;
            return (
              <RunPresence key={e.key} leaving={e.leaving} fresh={e.fresh} onGone={() => gone(e.key)} onSettled={() => settled(e.key)}>
                <Row first={compact && i === 0} onPress={e.leaving ? undefined : () => onOpen(r)} label={`${runTitle(r)}, ${runPill(r.state, r).word}. Open details`}>
                  {compact ? (
                    <View style={{ flexDirection: "row", gap: space[3], alignItems: "center" }}>
                      <RunAvatar r={r} />
                      <View style={{ flex: 1, gap: space[1], minWidth: 0 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
                          <Text numberOfLines={1} style={{ flex: 1, fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{runTitle(r)}</Text>
                          <StatePill state={r.state} run={r} />
                        </View>
                        <Meta text={[r.queueReason?.detail, r.provider, r.model, runAge(r, now), startedByText(r, me)].filter(Boolean).join(" · ")} />
                      </View>
                    </View>
                  ) : (
                    <View style={{ flexDirection: "row", gap: space[3], alignItems: "center" }}>
                      <RunAvatar r={r} />
                      <View style={{ flex: 3, minWidth: 0 }}>
                        <Text numberOfLines={1} style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{runTitle(r)}</Text>
                        {runSub(r) ? <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{runSub(r)}</Text> : null}
                      </View>
                      <Text numberOfLines={1} style={{ flex: 2, fontSize: type.body.fontSize, color: c.foregroundMuted }}>{[r.provider, r.model].filter(Boolean).join(" · ")}</Text>
                      <View style={{ flex: 2 }}><StatePill state={r.state} run={r} /></View>
                      <Text style={{ flex: 1, fontSize: type.body.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{runAge(r, now)}</Text>
                      <Text numberOfLines={1} style={{ flex: 1.4, fontSize: type.body.fontSize, color: c.foregroundMuted }}>{startedByText(r, me)}</Text>
                    </View>
                  )}
                </Row>
              </RunPresence>
            );
          })}
        </Group>
      )}
    </View>
  );
}

type RunDetail = { run: Record<string, unknown>; events: { at?: string; kind?: string; from?: string | null; to?: string; note?: string; by?: string; decision?: string; subject?: string; answer?: string }[] };
const eventText = (e: RunDetail["events"][number]) =>
  e.kind === "run" ? `${e.from ? `${e.from} → ` : ""}${e.to}${e.note ? ` · ${e.note}` : ""}`
  : e.kind === "permission" ? `permission ${e.decision}: ${e.subject}`
  : e.kind === "permission.answer" ? `${e.by} answered ${e.answer}: ${e.subject ?? ""}`
  : e.kind === "run.cancel" ? `cancelled by ${e.by}` : e.kind === "run.retry" ? `retry queued by ${e.by}` : e.kind ?? "";

// The run sheet (9.3.3): timeline, delivery sources, and Retry / Hand off / Cancel / Open conversation. Hand off is
// the only way a run waiting for quota moves to another provider: the engine itself waits in place.
function RunSheet(p: { repo: string; run: RunRow | null; me: string | null; a: Act; toast: ToastApi; openAgent?: (agentId: string) => void; onClose(): void }) {
  const { c } = useUi();
  const get = useRpc(runGet);
  const retry = useRpc(runRetry);
  const cancel = useRpc(runCancel);
  const handoff = useRpc(runHandoff);
  const [detail, setDetail] = useState<{ key: string; data?: RunDetail; error?: string } | null>(null);
  const [sure, setSure] = useState(false);
  const r = p.run;
  // The detail belongs to one run in one state; a change of either shows the loading block again and clears "sure".
  const detailKey = r ? `${r.run}:${r.state}` : null;
  const [sureKey, setSureKey] = useState(detailKey);
  if (sureKey !== detailKey) {
    setSureKey(detailKey);
    setSure(false);
    if (detailKey === null) setDetail(null); // closing drops the detail, so a reopen shows the loading block again
  }
  const shown = detail && detail.key === detailKey ? detail : null;
  useEffect(() => {
    if (!r) return;
    let live = true;
    const key = `${r.run}:${r.state}`;
    get({ repo: p.repo, run: r.run }).then((d) => live && setDetail({ key, data: d as RunDetail }), (e) => live && setDetail({ key, error: msg(e) }));
    return () => { live = false; };
  }, [r?.run, r?.state]); // eslint-disable-line react-hooks/exhaustive-deps -- refetch when the run changes state
  const now = useNow(1000);
  const del = r?.delivery;
  const checked = Array.isArray(del?.checked) ? (del!.checked as unknown[]).map(String).join(" · ") : null;
  return (
    <Sheet title={r ? runTitle(r) : "Run"} open={!!r} onOpenChange={(o) => { if (!o) p.onClose(); }} contentContainerStyle={{ gap: space[3] }}>
      {r ? (
        <>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
            <RunAvatar r={r} />
            <View style={{ flex: 1 }}><Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{`run ${r.run} · ${[r.provider, r.model].filter(Boolean).join(" · ")} · attempt ${r.attempt} · started by ${startedByText(r, p.me)} ${runAge(r, now)} ago`}</Text></View>
            <StatePill state={r.state} run={r} />
          </View>
          <View style={{ gap: space[1] }}>
            {shown?.error ? <InlineError text={`Couldn't read the run: ${shown.error}`} /> : !shown?.data ? <Skeleton h={56} /> :
              shown.data.events.filter((e) => e.kind !== "run.update").map((e, i) => (
                <View key={i} style={{ flexDirection: "row", gap: space[3] }}>
                  <Text style={{ width: 44, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{e.at ? clock(e.at, now) : ""}</Text>
                  <Text selectable style={{ flex: 1, fontSize: type.body.fontSize, color: e.to && ["lost", "no_report", "failed"].includes(e.to) ? c.statusDanger : c.foreground }}>{eventText(e)}</Text>
                </View>
              ))}
          </View>
          {del || ["lost", "no_report"].includes(r.state) ? (
            <Text selectable style={{ fontSize: type.meta.fontSize, color: needsAttention(r) ? c.statusDanger : c.foregroundMuted }}>
              Delivery: {del?.source ? `report from ${del.source}` : "no report yet"}{checked ? ` · checked ${checked}` : ""}{del?.lastError ? ` · ${del.lastError}` : ""}{del?.publishError ? ` · publish failed: ${del.publishError}` : ""}
            </Text>
          ) : null}
          {(del?.evidence ?? []).length ? (
            <View style={{ gap: space[1] }}>
              <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>What its turns left behind (a turn that ends within seconds is usually the provider, not the task):</Text>
              {(del!.evidence ?? []).map((e, i) => (
                <Text key={i} selectable style={{ fontSize: type.meta.fontSize, fontFamily: MONO, color: c.foreground }}>
                  {`${e.seconds != null ? `${e.seconds} s` : "?"} · ${e.text ? `“${e.text}”` : "no last message"}${e.error ? ` · ${e.error}` : ""}`}
                </Text>
              ))}
            </View>
          ) : null}
          {canHandOff(r) ? (
            <View style={{ gap: space[2] }}>
              <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>
                {`Waiting for ${r.queueReason?.pool ?? r.provider ?? "its provider"} quota${r.queueReason?.resetsAt ? ` (resets ${clock(r.queueReason.resetsAt, now)})` : ""}. It resumes here by itself, or hand it off to a provider with quota:`}
              </Text>
              {(r.handoff ?? []).length ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
                  {(r.handoff ?? []).map((t) => (
                    <Btn key={t.target} kind={t.available ? "secondary" : "quiet"} label={`Hand off to ${t.target}${t.available ? "" : " (no quota)"}`} a11y={`Hand off ${runTitle(r)} to ${t.target}`} disabled={!!p.a.busy}
                      onPress={() => void p.a.act(r.run, () => handoff({ repo: p.repo, run: r.run, to: t.target })).then((ok) => ok && p.onClose())} />
                  ))}
                </View>
              ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No other provider in the active profile.</Text>}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
            {canRetry(r) ? <Btn kind="accent" label="Retry" a11y={`Retry ${runTitle(r)}`} disabled={!!p.a.busy} onPress={() => void p.a.act(r.run, () => retry({ repo: p.repo, run: r.run })).then((ok) => ok && p.onClose())} /> : null}
            {r.agentId && p.openAgent ? <Btn kind="secondary" label="Open conversation" a11y="Open the agent's conversation" onPress={() => { p.onClose(); p.openAgent!(r.agentId!); }} /> : null}
            {canCancel(r) ? (sure
              ? <Btn kind="danger" label="Cancel the run and archive its agent" a11y="Confirm cancel" disabled={!!p.a.busy} onPress={() => void p.a.act(r.run, () => cancel({ repo: p.repo, run: r.run })).then((ok) => ok && p.onClose())} />
              : <Btn kind="quiet" label="Cancel run" a11y={`Cancel ${runTitle(r)}`} onPress={() => setSure(true)} />) : null}
          </View>
        </>
      ) : null}
    </Sheet>
  );
}

const pct = (w: { usedPercent: number | null }) => (w.usedPercent == null ? "–" : `${Math.round(w.usedPercent)}%`);

// Providers (9.3.4): one block per provider in the active profile, plus any provider with running agents.
function Providers({ data, repo, a }: { data: EngineStatus | null; repo: string; a: Act }) {
  const { c } = useUi();
  const pause = useRpc(providerPause);
  const now = useNow();
  if (!data?.panel) return data ? null : <View style={{ gap: space[2] }}><Title text="Providers" /><Skeleton h={96} r={radius.panel} /></View>;
  const list = data.panel.providers;
  const word = (x: ProviderBlock) => {
    const w = providerWord(x);
    return { t: w.text, col: w.tone === "warning" ? c.statusWarning : w.tone === "success" ? c.statusSuccess : c.foregroundMuted };
  };
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Providers" count={list.length} />
      {!list.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No provider in the active profile.</Text> : (
        <Group>
          {list.map((x, i) => {
            const w = word(x);
            const detail = !x.pause && x.status?.available === false
              ? [x.status.pausePercent != null ? `Pause threshold ${x.status.pausePercent}%` : x.status.detail, x.status.resetsAt ? `resumes ${clock(x.status.resetsAt, now)}` : null].filter(Boolean).join(" · ")
              : "";
            const meta = [
              x.running.length ? `${plural(x.running.length, "run")} on it${!x.allowed ? ` (${x.running.map((r) => `${r.role} · ${refText(r.ref, r.role)}`).join(", ")})` : ""}` : "no run on it",
              x.pause?.until ? untilText(x.pause.until, now) : null,
              x.quota?.error ? `quota: ${x.quota.error}` : null,
              detail || null,
            ].filter(Boolean).join(" · ");
            return (
              <Row key={x.name} first={i === 0} icon="Cpu" title={x.name} tag={w.t} tagColor={w.col} meta={meta}
                right={<Btn kind="quiet" label={x.pause ? "Resume" : "Pause"} a11y={`${x.pause ? "Resume" : "Pause"} ${x.name}`} disabled={!!a.busy}
                  onPress={() => void a.act(`p:${x.name}`, () => pause({ repo, provider: x.name, pause: !x.pause }))} />}>
                {(x.quota?.windows ?? []).map((q) => (
                  <View key={q.name} style={{ gap: space[1] }}>
                    <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>
                      <Text style={{ fontWeight: "600", color: c.foreground }}>{q.name} </Text>
                      <Text style={{ fontWeight: "600", color: (q.usedPercent ?? 0) >= 90 ? c.statusWarning : c.foreground }}>{pct(q)}</Text>
                      {q.resetsAt ? ` · resets ${clock(q.resetsAt, now)}` : ""}
                    </Text>
                    <Meter fraction={meterFraction(q.usedPercent, 100)} label={`${q.name} ${pct(q)} used`} color={c.foregroundMuted} />
                  </View>
                ))}
              </Row>
            );
          })}
        </Group>
      )}
    </View>
  );
}

// Capacity (9.3.5): busy and allowed slots per role, with a live override marked; Change opens Settings.
function Capacity({ data, onSettings }: { data: EngineStatus | null; onSettings(): void }) {
  const now = useNow();
  if (!data?.panel) return null;
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Capacity" right={<Btn kind="quiet" label="Change" a11y="Change capacity in Settings" onPress={onSettings} />} />
      <Group>
        {data.panel.capacity.map((x, i) => <CapacityRow key={x.role} first={i === 0} role={x.role} active={x.active} max={x.max} over={capacityOverride(x.role, data.overrides, now)} />)}
      </Group>
    </View>
  );
}

function CapacityRow({ first, role, active, max, over }: { first: boolean; role: string; active: number; max: number; over: string | null | undefined }) {
  const { c, reduceMotion } = useUi();
  const shownActive = useAnimatedNumber(active, reduceMotion);
  const shownMax = useAnimatedNumber(max, reduceMotion);
  return (
    <Row first={first} icon="Gauge" title={role} meta={over ?? undefined} metaColor={c.statusWarning}
      right={<Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: active >= max ? c.foreground : c.foregroundMuted, fontVariant: TABULAR }}>{shownActive} of {shownMax}</Text>}>
      <Meter fraction={meterFraction(active, max)} label={`${role} ${active} of ${max} busy`} color={active >= max ? c.foreground : c.foregroundMuted} />
    </Row>
  );
}

// A thin meter: the fill is full width, scaled from the left. useMeter starts at the current fraction (no mount animation).
function Meter({ fraction, label, color }: { fraction: number; label: string; color: string }) {
  const { c, reduceMotion } = useUi();
  const scale = useMeter(fraction, reduceMotion);
  return (
    <View accessibilityLabel={label} style={{ height: 4, borderRadius: 2, backgroundColor: c.surface2, overflow: "hidden" }}>
      <Animated.View style={{ height: 4, backgroundColor: color, transformOrigin: "left", transform: [{ scaleX: scale }] }} />
    </View>
  );
}

// Runtime (9.3.6): pauses, holds, deferrals, rules and overrides, with reason, author and expiry. Expired entries stay
// ten minutes, struck through, without actions.
function Runtime({ repo, entries, error, a }: { repo: string; entries: RuntimeEntry[] | null; error: string | null; a: Act }) {
  const { c } = useUi();
  const release = useRpc(runtimeRelease);
  const extend = useRpc(runtimeExtend);
  const now = useNow();
  if (!entries) return <View style={{ gap: space[2] }}><Title text="Runtime" /><Skeleton h={88} r={radius.panel} /></View>;
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Runtime" count={entries.filter((e) => !e.expired).length} />
      {error ? <InlineError text={error} /> : null}
      {!entries.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No pauses, holds, deferrals, rules or overrides.</Text> : (
        <Group>
          {entries.map((e, i) => (
            <Row key={e.id} first={i === 0} icon={e.kind === "override" ? "SlidersHorizontal" : "Pause"} iconColor={e.kind === "override" && !e.expired ? c.statusWarning : undefined}
              title={runtimeWhat(e)} strike={e.expired} tag={e.kind}
              meta={[e.reason, e.expired ? "expired" : untilText(e.until, now), `by ${e.by}`].filter(Boolean).join(" · ")}
              right={e.expired ? undefined : (
                <>
                  {typeof e.until === "string" ? <Btn kind="quiet" label="+1 h" a11y={`Extend ${runtimeWhat(e)} by an hour`} disabled={!!a.busy} onPress={() => void a.act(e.id, () => extend({ repo, id: e.id, for: new Date(Date.parse(e.until as string) + 3600_000).toISOString() }))} /> : null}
                  <Btn kind="quiet" label={runtimeAction(e)} a11y={`${runtimeAction(e)}: ${runtimeWhat(e)}`} disabled={!!a.busy}
                    onPress={() => void a.act(e.id, () => release({ repo, id: e.id }))} />
                </>
              )} />
          ))}
        </Group>
      )}
    </View>
  );
}

// The merge queue (workflow/spec/merge.md section 3a): one row per PR with its stage, the gate's reason, what clears it,
// the head next to the approved head and the retry count; then the merges of the last 15 minutes. Left out without a record.
function MergeQueuePanel({ repo, inbox: box }: { repo: string; inbox: Inbox | null }) {
  const { c } = useUi();
  const read = useRpc(webhookStatus);
  const q = useQuery({ queryKey: ["apm", "webhook-status"], queryFn: () => read({}), refetchInterval: 30_000 });
  const now = useNow(1000);
  // Loading and a failed read show; only a successful read without a record leaves the section out.
  if (!box) return <View style={{ gap: space[2] }}><Title text="Merge queue" /><Skeleton h={88} r={radius.panel} /></View>;
  const queue = box.mergeQueue;
  if (!queue) return box.error ? <View style={{ gap: space[2] }}><Title text="Merge queue" /><InlineError text={`Couldn't read the merge queue: ${box.error}`} /></View> : null;
  // Live updates is on when the listener is up; with no delivery for this repository yet the engine keeps its normal snapshot.
  const hook = q.data?.listening ? (q.data.repos.find((r) => r.repo.toLowerCase() === repo.toLowerCase())?.lastDelivery ? "Live updates on" : "Live updates on · no delivery yet") : q.data ? "Live updates off" : null;
  const header = [queue.snapshotAt ? `snapshot ${ago(queue.snapshotAt, now)}` : "no snapshot", hook, queue.paused ? `paused: ${queue.paused}` : null].filter(Boolean).join(" · ");
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Merge queue" count={queue.prs.length} right={<Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{header}</Text>} />
      {!queue.prs.length && !queue.merged.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No PR waits to merge</Text> : (
        <Group>
          {queue.prs.map((e, i) => {
            const s = MERGE_STAGE[e.stage];
            const stale = !!e.approvedHead && e.approvedHead !== e.head;
            return (
              <Row key={e.pr} first={i === 0} icon={s.icon} iconColor={c[s.color]} onPress={() => open(gh(repo, e.pr, true))} label={`Open PR #${e.pr} on GitHub`}
                title={<><Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c[s.color] }}>{s.word}</Text><Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{`PR #${e.pr}: ${e.why}`}</Text></>}
                tag={e.needsYou ? "needs you" : undefined} tagColor={c.statusWarning}
                meta={[e.clears ? `clears when ${e.clears}` : null, mergeMeta(e, now)].filter(Boolean).join(" · ")} metaColor={stale ? c.statusWarning : undefined} />
            );
          })}
          {queue.merged.map((m, i) => (
            <Row key={`m${m.pr}-${m.sha ?? i}`} first={!queue.prs.length && i === 0} icon="Check" iconColor={c.statusSuccess} title={`PR #${m.pr} merged`} meta={`${shortSha(m.sha)} · ${ago(m.at, now)}`} />
          ))}
        </Group>
      )}
    </View>
  );
}

// The newest webhook deliveries for this repository (the ring behind apm.webhook.status). Hidden while the listener is off.
function RecentActivity({ repo }: { repo: string }) {
  const { c } = useUi();
  const read = useRpc(webhookStatus);
  const q = useQuery({ queryKey: ["apm", "webhook-status"], queryFn: () => read({}), refetchInterval: 30_000 });
  useSubscription(boardChanges, {}, (e) => { if (!e.repo || e.repo.toLowerCase() === repo.toLowerCase()) void q.refetch(); });
  const now = useNow(1000);
  if (!q.data?.listening) return null;
  const rows = q.data.recent.filter((r) => r.repo.toLowerCase() === repo.toLowerCase());
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Recent activity" count={rows.length} />
      {!rows.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No deliveries yet</Text> : (
        <Group>
          {rows.map((r, i) => (
            <Row key={`${r.at}-${i}`} first={i === 0} onPress={r.target !== null ? () => open(`https://github.com/${repo}/issues/${r.target}`) : undefined} label={r.target !== null ? `Open #${r.target} on GitHub` : undefined}
              icon="Webhook" title={r.target !== null ? `${r.event} #${r.target}` : r.event}
              right={<Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(r.at, now)}</Text>} />
          ))}
        </Group>
      )}
    </View>
  );
}

// The standby overseer's status in plain words (apm-flow overseer say), then what the engine sees now (the watch
// facts the overseer was briefed on). Left out when the overseer said nothing and nothing is stuck.
function OverseerSays({ narrative, facts }: { narrative: Narrative | null; facts: WatchFact[] }) {
  const { c } = useUi();
  const now = useNow(1000);
  if (!narrative && !facts.length) return null;
  const parts = narrative ? [["Now", narrative.now], ["Stuck", narrative.stuck], ["Needs you", narrative.needs]] as const : [];
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Overseer" right={narrative ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(narrative.at, now)}</Text> : undefined} />
      <Group>
        {parts.map(([label, text], i) => (
          <Row key={label} first={i === 0} label={`${label}: ${text}`} icon={label === "Now" ? "Activity" : label === "Stuck" ? "OctagonAlert" : "Hand"} title={text} meta={label} />
        ))}
        {facts.map((f, i) => (
          <Row key={f.key} first={!parts.length && i === 0} label={f.text} icon="Eye" title={f.text} />
        ))}
      </Group>
    </View>
  );
}

// Recent Backlog promotions (24 h): shows why the engine started Backlog work (rank inputs and quota note).
function Promotions({ repo, items }: { repo: string; items: Promotion[] | null }) {
  const { c } = useUi();
  const now = useNow(1000);
  if (!items?.length) return null;
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Promoted from Backlog" count={items.length} />
      <Group>
        {items.map((p, i) => {
          const meta = [p.why, p.quota].filter(Boolean).join(" · ");
          const a11y = `${p.title ? `#${p.issue} ${p.title}` : `#${p.issue}`}${p.why ? `, ${p.why}` : ""}. Open on GitHub`;
          return (
            <Row key={`${p.issue}-${p.at}`} first={i === 0} label={a11y} onPress={() => open(gh(repo, p.issue, false))}
              icon="ArrowUpFromLine" title={`#${p.issue}${p.title ? ` ${p.title}` : ""}`} meta={meta}
              right={<Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(p.at, now)}</Text>} />
          );
        })}
      </Group>
    </View>
  );
}

export type { C };
