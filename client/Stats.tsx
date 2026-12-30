// Agent statistics (docs/design.md section 8): the Stats view, the PR summary's Agents section and the Settings section.
// Figures come from the server's agentStats RPC, which runs `apm-flow stats --json` in a checkout on the Paseo host.
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Platform, RefreshControl, Text, View, type TextStyle } from "react-native";
import {
  agentStats, apmSettings, checkCheckouts, checkoutPatch, keptStatsSchema as keptStats, longerWindow, statsCheckouts, tokenTotal,
  type AgentStats, type DeliveryStats, type PermissionFlow, type StatsRow, type StatsWindow,
} from "../shared/contracts";
import { useT, type MessageKey, type Translate } from "./i18n/index.ts";
import { useUserRefresh } from "./refresh";
import { cssEscaper, refocusIfLost, type FocusDoc } from "./focus-opener";
import { useFocusReturn } from "./useFocusReturn";
import { sameName } from "../shared/helpers.mjs";
import { human, minutes, money } from "../shared/stats-view.mjs";
import { Banner, Btn, Empty, InlineError, MONO, msg, SettingInput, Segmented, Skeleton, TABULAR, useUi } from "./kit";
import { useAnimatedNumber } from "./motion";
import { flowPercent, flowLabelLines, flowSummary, flowSvg, layoutFlow } from "./permission-flow";
import { checkoutSourceText, kpiScaled, kpis, kpiText, statsState, trendPath, updatedText, type Kpi } from "./stats-kpis";
import { contentWidth, optical, radius, space, type } from "./tokens";
import { TAB } from "./tab-timings.ts";
import { timeRpc, useTabFirstContent } from "./useTabTiming";
import { keptOptions, keptSince, readKept } from "./kept-read";
import { reportDayStart } from "./report-day.ts";
import { useReportDay } from "./useReportDay.ts";
import { KeptMark } from "./KeptMark";

export const STATS_KEY = ["apm", "stats"];
const CHECKOUTS_KEY = ["apm", "stats-checkouts"];
// The server caches statistics for 2 minutes, so a fresher client copy gains nothing: refocus and remount reuse it.
const STATS_STALE_MS = 2 * 60_000;
const STALE_POLL_MS = 2_000;
type Result = AgentStats | { status: "no-checkout" } | { status: "error"; message: string };

// Refresh bypasses the server's 2-minute cache: the next read of each active statistics query asks for a fresh one.
let forceNext = false;
export function refreshStats(qc: QueryClient) {
  forceNext = true;
  return qc.invalidateQueries({ queryKey: STATS_KEY }).finally(() => { forceNext = false; });
}

const roleName = (k: string) => k.charAt(0).toUpperCase() + k.slice(1);
const spokenTime = (ms: number, t: Translate) => {
  const m = Math.round(ms / 60_000);
  const h = Math.floor(m / 60);
  return h ? t("stats.spoken.time", { hours: t("stats.spoken.hours", { count: h }), minutes: t("stats.spoken.minutes", { count: m % 60 }) }) : t("stats.spoken.minutes", { count: m });
};
const spokenCost = (r: Pick<StatsRow, "costUsd" | "unpriced">, t: Translate) => t(r.unpriced ? "stats.spoken.costPartly" : "stats.spoken.cost", { cost: money(r.costUsd).replace("*", "") });
const rowLabel = (name: string, r: StatsRow, t: Translate) => t("stats.spoken.row", { name, runs: t("stats.runs", { count: r.runs }), time: spokenTime(r.activeMs, t), cost: spokenCost(r, t) });

const WINDOW_OPTIONS: { value: StatsWindow; labelKey: MessageKey }[] = [
  { value: "yesterday", labelKey: "stats.window.yesterday" }, { value: "7d", labelKey: "stats.window.7d" }, { value: "30d", labelKey: "stats.window.30d" }, { value: "all", labelKey: "stats.window.all" },
];

/* ---------- The Stats view ---------- */

// The views that wait for these reads (client/tab-timings.ts).
const STATS_VIEW: readonly string[] = ["stats"];

// The repository comes from the Board title (docs/design.md 2.1): this view has no picker of its own.
export function StatsView(p: { repo: string; window: StatsWindow; onWindow(w: StatsWindow): void }) {
  const { c, compact } = useUi();
  const t = useT();
  const [choosing, setChoosing] = useState(false);
  // Opening the editor replaces the Change button on the checkout row (or Choose checkout in the empty state); closing it returns focus to that button.
  const remember = useFocusReturn(choosing);
  const fetch = useRpc(agentStats);
  const repo = p.repo;
  // Last day is a fixed day: its key holds the zone and the day start, so a new day or a changed zone is another query and the
  // figures of the old day never stand in. Other windows keep their key.
  const day = useReportDay();
  const yesterday = p.window === "yesterday";
  // The first instant of the previous report day: the day that holds the instant just before today's start.
  const since = yesterday ? new Date(reportDayStart(day.start - 1, day.zone)).toISOString() : null;
  const key = (yesterday ? [...STATS_KEY, repo, p.window, day.zone ?? "", since] : [...STATS_KEY, repo, p.window]) as readonly unknown[];
  const q = useQuery({
    queryKey: key,
    enabled: !(yesterday && day.waiting),
    // The view shows no issue rows, so it asks for none and the server reads no issue titles.
    // The kept entry holds one window per repository with its figures: another window is a miss. A saved read the server
    // sent while it reads fresh figures (`stale`) is no good answer to keep.
    queryFn: (ctx) => readKept(ctx, { repo, contract: agentStats, views: STATS_VIEW, good: (r) => r.status === "ok" && !r.stale && (since === null || r.since === since), store: (r) => ({ window: p.window, data: r }) },
      () => fetch({ repo, window: p.window, issues: { offset: 0, limit: 0 }, refresh: forceNext || undefined })),
    ...keptOptions({ key, repo, name: agentStats.name, schema: keptStats, staleMs: STATS_STALE_MS, pick: (s) => (s.window === p.window && (since === null || s.data.since === since) ? s.data : null) }),
    // The server answered with its last saved read while it reads fresh figures: ask again, silently, until they arrive.
    refetchInterval: (query) => (query.state.data?.status === "ok" && query.state.data.stale ? STALE_POLL_MS : false),
    // While a new window loads the previous figures stay; another repository's never stand in, nor those of an earlier Last day
    // (the day or the zone changed).
    placeholderData: (prev, prevQuery) => {
      if (prevQuery?.queryKey[2] !== repo) return undefined;
      const oldDay = prevQuery.queryKey[3] === "yesterday" && yesterday && prevQuery.queryKey.slice(4).join() !== key.slice(4).join();
      return oldDay ? undefined : prev;
    },
  });
  const data = q.data;
  const keptAt = keptSince(key, q);
  // A save from the empty state unmounts that Choose checkout button once figures arrive: focus then goes to Change checkout on the row (web only).
  const wasEmpty = useRef(false);
  const isEmpty = data?.status === "no-checkout";
  useEffect(() => {
    if (wasEmpty.current && !isEmpty && Platform.OS === "web") refocusIfLost(t("stats.checkout.changeA11y"), (globalThis as { document?: FocusDoc }).document, cssEscaper(globalThis))?.focus();
    wasEmpty.current = isEmpty;
  }, [isEmpty, t]);
  // The last figures read for this repository: they stay under the error banner when a later read fails (8.7).
  const [last, setLast] = useState<{ key: string; data: AgentStats } | null>(null);
  const lastKey = `${repo} ${p.window} ${since ?? ""}`;
  if (data?.status === "ok" && !q.isPlaceholderData && (last?.data !== data || last.key !== lastKey)) setLast({ key: lastKey, data });
  const shown = data?.status === "ok" ? data : data?.status === "error" && last?.key === lastKey ? last.data : null;
  const loading = !data && q.isLoading;
  useTabFirstContent(!loading && !q.isPlaceholderData, { label: TAB.stats });
  // Only the user's own pull shows "Updating…" and the spinner; polls and refocus refetches stay silent.
  const pull = useUserRefresh(() => refreshStatsQuery(q.refetch));
  const updating = pull.refreshing && !loading;

  let content: ReactNode;
  if (q.error && !data) content = <Banner text={t("stats.readFailed", { error: msg(q.error) })} onRetry={() => void q.refetch()} />;
  else if (data?.status === "no-checkout") {
    content = (
      <Empty title={t("stats.noCheckout.title", { repo })}
        text={t("stats.noCheckout.text")}>
        {choosing ? null : <Btn kind="secondary" label={t("stats.chooseCheckout")} a11y={t("stats.chooseCheckout")} onPress={() => { remember(); setChoosing(true); }} />}
      </Empty>
    );
  } else {
    const failed = data?.status === "error" ? data.message : q.error ? msg(q.error) : null;
    const state = shown ? statsState(shown) : null;
    const next = longerWindow(p.window);
    const delivery = shown?.delivery ?? null;
    // The previous window's empty or no-delivery state must not stand in, with this window's text, for one still loading.
    const pending = q.isPlaceholderData && state !== null && state !== "ready";
    content = (
      <>
        {failed ? <Banner text={t("stats.readFailed", { error: failed })} onRetry={() => void q.refetch()} /> : null}
        {failed && !shown ? null : pending ? (
          <View aria-busy accessibilityLabel={t("stats.loadingA11y")} style={{ gap: space[6] }}><TileSkeletons /><Skeleton h={132} r={radius.panel} /></View>
        ) : state === "empty" ? (
          <Empty title={t("stats.empty.title", { window: t(`stats.window.last.${p.window}`) })} text={next ? t("stats.empty.text") : undefined}>
            {next ? <Btn kind="secondary" label={t(`stats.window.show.${next}`)} a11y={t(`stats.window.show.${next}`)} onPress={() => p.onWindow(next)} /> : null}
          </Empty>
        ) : (
          <View aria-busy={loading} accessibilityLabel={loading ? t("stats.loadingA11y") : undefined} style={{ gap: space[6] }}>
            <View style={{ gap: space[3] }}>
              {delivery ? <Tiles delivery={delivery} /> : state === "all-time" ? (
                <Empty title={t("stats.allTime.title")}>
                  <Btn kind="secondary" label={t("stats.window.show.30d")} a11y={t("stats.window.show.30d")} onPress={() => p.onWindow("30d")} />
                </Empty>
              ) : state === "no-delivery" ? (
                <Empty title={t("stats.noDelivery.title")} text={t("stats.noDelivery.text")} />
              ) : <TileSkeletons />}
              {shown ? <Totals data={shown} /> : null}
            </View>
            {shown?.permissions?.flow ? <PermissionFlowChart flow={shown.permissions.flow} /> : null}
            {delivery ? <AgentTable rows={delivery.byAgent} /> : loading ? <Skeleton h={132} r={radius.panel} /> : null}
            {shown ? <Note unpriced={shown.unpriced} /> : null}
          </View>
        )}
      </>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      <ScrollView style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: compact ? space[3] : space[4], paddingHorizontal: compact ? space[3] : space[6], paddingBottom: space[6] }}
        refreshControl={compact ? <RefreshControl refreshing={updating} onRefresh={pull.start} tintColor={c.foregroundMuted} /> : undefined}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: space[6] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[3], flexWrap: "wrap" }}>
            <View style={{ width: compact ? "100%" : 264 }}>
              <Segmented options={WINDOW_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) }))} value={p.window} onChange={p.onWindow} a11y={t("stats.windowA11y")} />
            </View>
            <View style={{ flex: 1 }} />
            {/* Kept figures say they are old where "Updated" would say when they were computed. */}
            <KeptMark at={keptAt} inset={false} tight />
            {keptAt === null && (shown || updating) ? (
              <Text aria-live="polite" style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{updating ? t("stats.updating") : updatedText(shown!.computedAt, t)}</Text>
            ) : null}
          </View>
          <CheckoutRow repo={repo} editing={choosing} onEditing={(on) => { if (on) remember(); setChoosing(on); }} />
          {content}
        </View>
      </ScrollView>
    </View>
  );
}

// Pull to refresh asks the server for a fresh read too.
const refreshStatsQuery = async (refetch: () => Promise<unknown>) => {
  forceNext = true;
  try { await refetch(); } finally { forceNext = false; }
};

/* ---------- KPI tiles ---------- */

const TILE_W = 80;
const TILE_H = 28;

// The trend line is inline SVG through the host Icon, clipped to its box like ApmLockup. Non-null observations connect
// into one continuous line across null gaps; fewer than two non-null points render empty.
function Trend({ points, color }: { points: (number | null)[]; color: string }) {
  const d = trendPath(points, TILE_W, TILE_H);
  if (!d) return <View style={{ width: TILE_W, height: TILE_H }} />;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TILE_W} ${TILE_H}" preserveAspectRatio="xMidYMid meet"><path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width: TILE_W, height: TILE_H, overflow: "hidden", alignItems: "center", justifyContent: "center" }}>
      <Icon icon={{ svg }} size={TILE_W} />
    </View>
  );
}

// A number that eases to its new value. It is its own component, so a figure that was "–" mounts it fresh and starts at the
// real value (it shows at once). The spring overshoots, so the integer is held in [0, max] before it is formatted.
function AnimText({ value, max, text, style }: { value: number; max?: number; text(n: number): string; style: TextStyle }) {
  const { reduceMotion } = useUi();
  const shown = useAnimatedNumber(value, reduceMotion);
  return <Text numberOfLines={1} style={style}>{text(Math.min(max ?? Infinity, Math.max(0, shown)))}</Text>;
}

function tileLabel(k: Kpi, t: Translate): string {
  if (k.value === null) return t("stats.tile.noData", { label: k.label });
  if (!k.change) return t("stats.tile.a11y", { label: k.label, text: k.text });
  return t("stats.tile.a11yChange", { label: k.label, text: k.text, change: k.change });
}

function Tile({ k }: { k: Kpi }) {
  const { c, compact } = useUi();
  const t = useT();
  const tone = k.good === null ? c.foregroundMuted : k.good ? c.statusSuccess : c.foregroundMuted;
  const big = { fontSize: type.display.fontSize, lineHeight: type.display.lineHeight, fontWeight: type.display.fontWeight, color: c.foreground, fontVariant: TABULAR } as const;
  return (
    <View accessible accessibilityLabel={tileLabel(k, t)}
      style={{ flexGrow: 1, flexBasis: compact ? "45%" : "22%", minWidth: compact ? 140 : 180, gap: space[1], padding: space[4], backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: radius.panel }}>
      <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{k.label}</Text>
      {k.value === null ? <Text numberOfLines={1} style={big}>–</Text>
        : <AnimText value={kpiScaled(k.key, k.value)} max={k.key === "firstPassRate" ? 100 : undefined} text={(n) => kpiText(k.key, n, t)} style={big} />}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space[2] }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontSize: type.meta.fontSize, fontWeight: "500", color: tone, fontVariant: TABULAR }}>{k.change ?? " "}</Text>
        <Trend points={k.trend} color={k.good ? c.statusSuccess : c.foregroundMuted} />
      </View>
    </View>
  );
}

const TILE_ROW = { flexDirection: "row", flexWrap: "wrap", gap: space[3] } as const;
function Tiles({ delivery }: { delivery: DeliveryStats }) {
  const t = useT();
  return <View style={TILE_ROW}>{kpis(delivery, t).map((k) => <Tile key={k.key} k={k} />)}</View>;
}
function TileSkeletons() {
  const { compact } = useUi();
  return <View style={TILE_ROW}>{[0, 1, 2, 3].map((i) => <View key={i} style={{ flexGrow: 1, flexBasis: compact ? "45%" : "22%", minWidth: compact ? 140 : 180 }}><Skeleton h={112} r={radius.panel} /></View>)}</View>;
}

// One cost and one token figure for the window in a secondary summary strip matching the KPI tile framing.
function Totals({ data }: { data: AgentStats }) {
  const { c } = useUi();
  const t = useT();
  const tot = data.totals;
  const style = { fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: "600", color: c.foreground, fontVariant: TABULAR } as const;
  // The values ease on a window change like the tiles: cents and tokens, as integers.
  const items: [string, string, number, (n: number) => string][] = [
    [t("stats.totals.cost"), money(tot.costUsd, tot.unpriced), Math.round(tot.costUsd * 100), (n) => money(n / 100, tot.unpriced)],
    [t("stats.totals.tokens"), human(tokenTotal(tot)), tokenTotal(tot), human],
  ];
  return (
    <View style={{
      flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space[6], rowGap: space[2],
      paddingHorizontal: space[4], paddingVertical: space[3],
      backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: radius.panel,
    }}>
      {items.map(([label, value, n, fmt]) => (
        <View key={label} accessible accessibilityLabel={`${label} ${value}`} style={{ flexDirection: "row", alignItems: "baseline", gap: space[2] }}>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{label}</Text>
          <AnimText value={n} text={fmt} style={style} />
        </View>
      ))}
    </View>
  );
}

/* ---------- Permission flow ---------- */

const FLOW_NODE_W = 8;
const FLOW_GAP = 12;
const FLOW_MIN_H = 4;
const FLOW_LINE = type.meta.lineHeight;

// Where permission requests ended: a Sankey of the window's requests (docs/design.md 8.3). Ribbons are inline SVG through
// the host Icon, clipped to their box like Trend; the labels are Text beside each node, the last column's right of the chart.
function PermissionFlowChart({ flow }: { flow: PermissionFlow }) {
  const { c, compact } = useUi();
  const t = useT();
  const [width, setWidth] = useState(0);
  const tone = { allow: c.statusSuccess, deny: c.statusDanger, ask: c.statusWarning, neutral: c.foregroundMuted };
  const labelW = compact ? 132 : 210;
  // On a phone the first column is close to the second and has no label (the heading gives the total). The other three
  // columns share the width so that each label has room for its name and count, and the last column shows no share.
  const cols: [number, number, number, number] = compact ? [0, 0.06, 0.5, 1] : [0, 1 / 3, 2 / 3, 1];
  const w = Math.max(0, width - labelW);
  const layout = w > 0 ? layoutFlow(flow, { width: w, plot: compact ? 150 : 200, nodeW: FLOW_NODE_W, gap: FLOW_GAP, minH: FLOW_MIN_H, cols }) : null;
  const H = layout ? Math.ceil(layout.height) : 0;
  const at = new Map((layout?.nodes ?? []).map((n) => [n.id, n]));
  const chart = layout ? flowSvg(layout, w, FLOW_NODE_W, tone) : null;
  return (
    <View style={{ gap: space[2] }}>
      <Text accessibilityRole="header" style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{compact ? t("stats.permissionFlow.headingCount", { n: flow.requests }) : t("stats.permissionFlow.heading")}</Text>
      <View style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: radius.panel, padding: compact ? space[3] : space[4] }}>
        {flow.requests === 0 ? (
          <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("stats.permissionFlow.empty")}</Text>
        ) : (
          <View accessible accessibilityLabel={flowSummary(flow, t)} onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))} style={{ width: "100%", height: H || undefined, minHeight: 1 }}>
            {layout ? (
              <>
                <View style={{ position: "absolute", left: 0, top: 0, width: w, height: H, overflow: "hidden", alignItems: "flex-start", justifyContent: "flex-start" }}>
                  <Icon icon={{ svg: chart!.svg }} size={chart!.iconSize} />
                </View>
                {layout.nodes.filter((n) => !(compact && n.col === 0)).map((n) => {
                  const last = n.col === 3;
                  // A label above the third column's first node has nothing to its right but ribbons, so it may run on to the last column.
                  const next = n.col < 2 && n.y + n.h / 2 + FLOW_LINE / 2 <= (at.get("escalated")?.y ?? 0) ? 1 : cols[n.col + 1] ?? 1;
                  const avail = last ? labelW - FLOW_NODE_W - space[1] : (next - cols[n.col]) * (w - FLOW_NODE_W) - FLOW_NODE_W - space[2];
                  // A phone label sits on a plate of the card colour, so no ribbon runs behind its text; a count that does not fit beside its name goes on a second line, when the node and the gap below it leave room for two lines. Otherwise the name is cut and the count stays.
                  const lines = compact && n.h + FLOW_GAP >= 2 * FLOW_LINE ? flowLabelLines(t(n.labelKey), n.value, avail - 2 * space[1], type.caption.fontSize) : 1;
                  return (
                    <View key={n.id} style={compact
                      ? { position: "absolute", left: n.x + FLOW_NODE_W + space[1], top: n.y + n.h / 2 - (FLOW_LINE * lines) / 2, maxWidth: avail, overflow: "hidden", flexDirection: lines === 2 ? "column" : "row", gap: lines === 2 ? 0 : space[1], alignItems: lines === 2 ? "flex-start" : "center", backgroundColor: c.surface1, borderRadius: radius.control, paddingHorizontal: space[1] }
                      : { position: "absolute", left: n.x + FLOW_NODE_W + space[1], top: n.y + n.h / 2 - FLOW_LINE / 2, width: avail, overflow: "hidden", flexDirection: "row", gap: space[1], alignItems: "center" }}>
                      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: compact ? type.caption.fontSize : type.meta.fontSize, lineHeight: FLOW_LINE, color: c.foregroundMuted }}>{t(n.labelKey)}</Text>
                      <Text style={{ fontSize: compact ? type.caption.fontSize : type.meta.fontSize, lineHeight: FLOW_LINE, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{n.value}</Text>
                      {!compact ? <Text style={{ fontSize: compact ? type.caption.fontSize : type.meta.fontSize, lineHeight: FLOW_LINE, color: c.foregroundMuted, fontVariant: TABULAR }}>{flowPercent(n.value, flow.requests)}</Text> : null}
                    </View>
                  );
                })}
              </>
            ) : null}
          </View>
        )}
      </View>
    </View>
  );
}

/* ---------- By agent ---------- */

type AgentRow = DeliveryStats["byAgent"][number];
// A row with no transcript run has no cost: "–", never $0.00. An older CLI sends neither field.
const agentCost = (r: AgentRow) => (r.costUsd == null ? "–" : money(r.costUsd, !!r.unpriced));
const agentTokens = (r: AgentRow) => (r.tokens == null ? "–" : human(r.tokens));
const agentMedian = (r: AgentRow) => (r.medianMs == null ? "–" : minutes(r.medianMs));
const AGENT_COLUMNS: { headKey: MessageKey; value(r: AgentRow): string }[] = [
  { headKey: "stats.col.prs", value: (r) => String(r.prs) },
  { headKey: "stats.col.merged", value: (r) => String(r.merged) },
  { headKey: "stats.col.revise", value: (r) => String(r.reviseRounds) },
  { headKey: "stats.col.median", value: agentMedian },
  { headKey: "stats.col.cost", value: agentCost },
  { headKey: "stats.col.tokens", value: agentTokens },
];

// What a screen reader reads for one row of the table.
function agentLabel(r: AgentRow, t: Translate): string {
  const parts = [
    t("stats.agent.prs", { count: r.prs }), t("stats.agent.merged", { n: r.merged }), t("stats.agent.rounds", { count: r.reviseRounds }),
    t("stats.agent.medianTime", { time: r.medianMs == null ? t("stats.agent.none") : spokenTime(r.medianMs, t) }),
    ...(r.costUsd == null ? [] : [spokenCost({ costUsd: r.costUsd, unpriced: !!r.unpriced }, t)]),
    ...(r.tokens == null ? [] : [t("stats.agent.tokens", { tokens: human(r.tokens) })]),
  ];
  return t("stats.agent.a11y", { agent: r.agent, parts: parts.join(", ") });
}

function AgentTable({ rows }: { rows: AgentRow[] }) {
  const { c, compact } = useUi();
  const t = useT();
  if (!rows.length) return null;
  return (
    <View style={{ gap: space[2] }}>
      <Text accessibilityRole="header" style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{t("stats.byAgent")}</Text>
      <View style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: radius.panel, overflow: "hidden" }}>
        {compact ? null : (
          <View style={{ height: 32, paddingHorizontal: space[3], flexDirection: "row", alignItems: "center" }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 160, fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("stats.col.agent")}</Text>
            {AGENT_COLUMNS.map((col) => <Text key={col.headKey} numberOfLines={1} style={{ width: 72, textAlign: "right", fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t(col.headKey)}</Text>)}
          </View>
        )}
        {rows.map((r, i) => {
          const label = agentLabel(r, t);
          const style = { minHeight: compact ? 56 : 44, paddingHorizontal: space[3], justifyContent: "center" as const, borderTopWidth: i || !compact ? 1 : 0, borderColor: c.border };
          return (
            <View key={r.agent} accessible accessibilityLabel={label} style={style}>
              {compact ? (
                <View style={{ gap: optical }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
                    <Text numberOfLines={1} style={{ flex: 1, fontSize: type.body.fontSize, fontWeight: "500", color: c.foreground }}>{r.agent}</Text>
                    <Text style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{agentMedian(r)}</Text>
                  </View>
                  <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>
                    {[t("stats.agent.prs", { count: r.prs }), t("stats.agent.merged", { n: r.merged }), t("stats.agent.revise", { n: r.reviseRounds }), r.costUsd == null ? null : agentCost(r), r.tokens == null ? null : agentTokens(r)].filter(Boolean).join(" · ")}
                  </Text>
                </View>
              ) : (
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <Text numberOfLines={1} style={{ flex: 1, minWidth: 160, fontSize: type.body.fontSize, fontWeight: "500", color: c.foreground }}>{r.agent}</Text>
                  {AGENT_COLUMNS.map((col, j) => (
                    <Text key={col.headKey}numberOfLines={1} style={{ width: 72, textAlign: "right", fontSize: type.body.fontSize, fontWeight: j === 1 ? "600" : "400", color: c.foreground, fontVariant: TABULAR }}>{col.value(r)}</Text>
                  ))}
                </View>
              )}
            </View>
          );
        })}
      </View>
    </View>
  );
}

const PRICES_KEY = "stats.prices";
function Note({ unpriced }: { unpriced: boolean }) {
  const { c } = useUi();
  const t = useT();
  const line = (content: ReactNode) => <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{content}</Text>;
  // The settings key stays monospace inside the sentence: the sentence is cut where {key} stands.
  const [before, after] = t("stats.note.partly", { key: PRICES_KEY }).split(PRICES_KEY);
  return (
    <View style={{ gap: space[1] }}>
      {line(t("stats.note.cost"))}
      {unpriced ? line(<>{before}<Text style={{ fontFamily: MONO }}>{PRICES_KEY}</Text>{after}</>) : null}
    </View>
  );
}

/* ---------- The PR summary's Agents section (8.4) ---------- */

// Started when the summary opens, beside the summary's own query, so a slow read never holds it back.
export function usePrAgents(repo: string, pr: number, enabled: boolean) {
  const fetch = useRpc(agentStats);
  return useQuery({
    queryKey: [...STATS_KEY, "pr", repo, pr], queryFn: () => fetch({ repo, window: "all", pr, refresh: forceNext || undefined }), enabled, retry: false,
    // The server answered with its saved read while it reads fresh figures: ask again, silently, until they arrive.
    refetchInterval: (query) => (query.state.data?.status === "ok" && query.state.data.stale ? STALE_POLL_MS : false),
  });
}

// Left out when there are no runs, no checkout or an error: the Stats view says why figures are missing.
export function PrAgents({ data }: { data: Result | undefined }) {
  const { c } = useUi();
  const t = useT();
  if (data?.status !== "ok" || data.totals.runs === 0) return null;
  const tot = data.totals;
  const small = { fontSize: type.meta.fontSize, fontVariant: TABULAR } as const;
  return (
    <View style={{ gap: space[1] }}>
      <Text accessibilityRole="header" style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{t("stats.prAgents.title")}</Text>
      {/* Saved figures say they are old until the fresh read replaces them. */}
      <KeptMark at={data.stale ? Date.parse(data.computedAt) : null} inset={false} tight />
      <Text style={{ ...small, color: c.foregroundMuted }}>{t("stats.prAgents.summary", { cost: money(tot.costUsd, tot.unpriced), time: minutes(tot.activeMs), runs: t("stats.runs", { count: tot.runs }) })}</Text>
      {data.byRole.map((r) => (
        <View key={r.key} accessible accessibilityLabel={rowLabel(roleName(r.key), r, t)} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <Text style={{ ...small, color: c.foreground }}>{roleName(r.key)}</Text>
          <Text style={{ ...small, flex: 1, color: c.foregroundMuted }}>{t("stats.prAgents.row", { runs: t("stats.runs", { count: r.runs }), time: minutes(r.activeMs) })}</Text>
          <Text style={{ ...small, fontWeight: "600", color: c.foreground }}>{money(r.costUsd, r.unpriced)}</Text>
        </View>
      ))}
    </View>
  );
}

/* ---------- The checkout in use (8.6) ---------- */

// react-native-web ignores ellipsizeMode, so on web the cut at the start comes from right-to-left flow; the left-to-right marks around the path keep its slashes in order.
const HEAD_CUT = { direction: "rtl", textAlign: "left" } as const;

// One line: which checkout the figures come from (the source sentence is in the accessible label only), with Change to set, change or clear the path. The path is
// checked first (`checkCheckouts`), then saved alone: only `statsCheckouts` is patched, so an open Settings form is untouched.
function CheckoutRow({ repo, editing, onEditing }: { repo: string; editing: boolean; onEditing(on: boolean): void }) {
  const { c } = useUi();
  const t = useT();
  const qc = useQueryClient();
  const store = useSettings(apmSettings);
  const fetch = useRpc(statsCheckouts);
  const check = useRpc(checkCheckouts);
  const q = useQuery({ queryKey: CHECKOUTS_KEY, queryFn: () => timeRpc(statsCheckouts, () => fetch({}), STATS_VIEW) });
  const found = q.data?.checkouts.find((x) => x.repo === repo);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const saved = store.status === "ready" ? Object.entries(store.values.statsCheckouts).find(([r]) => sameName(r, repo))?.[1] ?? "" : "";
  const open = () => { setText(saved); setError(null); onEditing(true); };
  const close = () => { setError(null); onEditing(false); };
  const save = async (path: string) => {
    if (store.status !== "ready") return;
    setBusy(true);
    setError(null);
    try {
      if (path.trim()) {
        const { errors } = await check({ checkouts: { [repo]: path.trim() } });
        if (errors[repo]) return setError(errors[repo]);
      }
      if (!(await store.save({ ...store.values, statsCheckouts: checkoutPatch(store.values.statsCheckouts, repo, path) }, store.revision))) {
        void store.reload();
        return setError(t("stats.checkout.saveFailed"));
      }
      onEditing(false);
      await Promise.all([qc.invalidateQueries({ queryKey: CHECKOUTS_KEY }), qc.invalidateQueries({ queryKey: STATS_KEY })]);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  const headCut = Platform.OS === "web" && !!found?.path;
  return (
    <View style={{ gap: space[2] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
        <View accessible accessibilityLabel={t("stats.checkout.a11y", { repo, path: found?.path ?? t("stats.checkout.none"), source: checkoutSourceText(found, t) })} style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("stats.checkout.label")}</Text>
          <Text selectable numberOfLines={1} ellipsizeMode="head" style={{ flex: 1, minWidth: 0, fontFamily: MONO, fontSize: type.meta.fontSize, color: found?.path ? c.foreground : c.foregroundMuted, ...(headCut ? HEAD_CUT : null) }}>{headCut ? `\u200E${found.path}\u200E` : found?.path ?? (q.isLoading ? t("stats.checkout.looking") : t("stats.checkout.noCheckout"))}</Text>
        </View>
        {editing ? null : <Btn kind="quiet" label={t("common.change")} a11y={t("stats.checkout.changeA11y")} onPress={open} />}
      </View>
      {editing ? (
        <View style={{ gap: space[2] }}>
          <SettingInput label={t("stats.checkout.pathLabel", { repo })} value={text} resetKey={repo} placeholder={t("stats.checkout.placeholder")} mono autoFocus invalid={!!error} onChangeText={(next) => { setText(next); setError(null); }} />
          {error ? <InlineError text={error} /> : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap" }}>
            <Btn kind="accent" label={busy ? t("common.saving") : t("common.save")} a11y={t("stats.checkout.saveA11y")} disabled={busy || store.status !== "ready" || !text.trim()} onPress={() => void save(text)} />
            {saved ? <Btn kind="secondary" label={t("stats.checkout.useFound")} a11y={t("stats.checkout.useFoundA11y")} disabled={busy} onPress={() => void save("")} /> : null}
            <Btn kind="quiet" label={t("common.cancel")} a11y={t("common.cancel")} disabled={busy} onPress={close} />
          </View>
        </View>
      ) : null}
    </View>
  );
}
