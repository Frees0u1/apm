// Agent statistics (docs/design.md section 8): the Stats view, the PR summary's Agents section and the Settings section.
// Figures come from the server's agentStats RPC, which runs `apm-flow stats --json` in a checkout on the Paseo host.
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, RefreshControl, Text, View } from "react-native";
import {
  agentStats, longerWindow, STATS_FIRST, STATS_PAGE, STATS_WINDOWS, statsCheckouts, tokenTotal, WINDOW_TEXT,
  type AgentStats, type IssueRow, type PermissionStats, type StatsRow, type StatsWindow,
} from "../shared/contracts";
import { useUserRefresh } from "./refresh";
import { human, minutes, money } from "../shared/stats-view.mjs";
import { age } from "./format";
import { Banner, Btn, Empty, MONO, msg, open, PickRow, SettingGroup, SettingInput, SettingRow, Sheet, TABULAR, useUi, Press } from "./kit";
import { type } from "./tokens";

export const STATS_KEY = ["apm", "stats"];
// The server caches statistics for 2 minutes, so a fresher client copy gains nothing: refocus and remount reuse it.
const STATS_STALE_MS = 2 * 60_000;
type Result = AgentStats | { status: "no-checkout" } | { status: "error"; message: string };

// Refresh bypasses the server's 2-minute cache: the next read of each active statistics query asks for a fresh one.
let forceNext = false;
export function refreshStats(qc: QueryClient) {
  forceNext = true;
  return qc.invalidateQueries({ queryKey: STATS_KEY }).finally(() => { forceNext = false; });
}

const roleName = (k: string) => k.charAt(0).toUpperCase() + k.slice(1);
const spokenTime = (ms: number) => {
  const m = Math.round(ms / 60_000);
  const h = Math.floor(m / 60);
  const part = (n: number, u: string) => `${n} ${u}${n === 1 ? "" : "s"}`;
  return h ? `${part(h, "hour")} ${part(m % 60, "minute")}` : part(m, "minute");
};
const spokenCost = (r: StatsRow) => `estimated cost ${money(r.costUsd).replace("*", "")}${r.unpriced ? ", partly priced" : ""}`;
const rowLabel = (name: string, r: StatsRow) => `${name}: ${r.runs} run${r.runs === 1 ? "" : "s"}, ${spokenTime(r.activeMs)}, ${spokenCost(r)}`;

/* ---------- The Stats view ---------- */

export function StatsView(p: { repos: string[]; window: StatsWindow; onWindow(w: StatsWindow): void; repo: string; onRepo(r: string): void; onOpenSettings(): void }) {
  const { c, compact } = useUi();
  const fetch = useRpc(agentStats);
  const [limit, setLimit] = useState(STATS_FIRST);
  const [picking, setPicking] = useState(false);
  // Content width: the column's max 960 inside the side padding; narrower tables drop two columns (8.2).
  const [width, setWidth] = useState(960);
  const repo = p.repos.includes(p.repo) ? p.repo : p.repos[0];
  const q = useQuery({
    queryKey: [...STATS_KEY, repo, p.window, limit],
    queryFn: () => fetch({ repo, window: p.window, issues: { offset: 0, limit }, refresh: forceNext || undefined }),
    staleTime: STATS_STALE_MS,
    // While a new window or page loads the previous figures stay; another repository's never stand in.
    placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[2] === repo ? prev : undefined),
  });
  const choose = (w: StatsWindow) => { setLimit(STATS_FIRST); p.onWindow(w); };
  const data = q.data;
  // The last figures read for this repository: they stay under the error banner when a later read fails (8.7).
  const [last, setLast] = useState<{ key: string; data: AgentStats } | null>(null);
  const lastKey = `${repo} ${p.window}`;
  if (data?.status === "ok" && !q.isPlaceholderData && (last?.data !== data || last.key !== lastKey)) setLast({ key: lastKey, data });
  const shown = data?.status === "ok" ? data : data?.status === "error" && last?.key === lastKey ? last.data : null;
  const loading = !data && q.isLoading;
  // Only the user's own pull shows "Updating…" and the spinner; polls and refocus refetches stay silent.
  const pull = useUserRefresh(() => refreshStatsQuery(q.refetch));
  const updating = pull.refreshing && !loading;

  let content: ReactNode;
  if (q.error && !data) content = <Banner text={`Couldn't read agent statistics: ${msg(q.error)}`} onRetry={() => void q.refetch()} />;
  else if (data?.status === "no-checkout") {
    content = (
      <Empty title={`No checkout of ${repo} on this host`}
        text={`Agent statistics come from the agent transcripts on the machine that ran the agents. Open a checkout of ${repo} as a Paseo workspace on this host, or set its path in Settings.`}>
        <Btn kind="secondary" label="Open Settings" a11y="Open Settings" onPress={p.onOpenSettings} />
      </Empty>
    );
  } else {
    const failed = data?.status === "error" ? data.message : q.error ? msg(q.error) : null;
    const none = shown && shown.totals.runs === 0;
    const next = longerWindow(p.window);
    content = (
      <>
        {failed ? <Banner text={`Couldn't read agent statistics: ${failed}`} onRetry={() => void q.refetch()} /> : null}
        {failed && !shown ? null : none ? (
          <Empty title={`No agent runs ${WINDOW_TEXT[p.window].last}`} text={`Runs show here once an agent has worked in ${repo} on this host. Try a longer window.`}>
            {next ? <Btn kind="secondary" label={WINDOW_TEXT[next].show} a11y={WINDOW_TEXT[next].show} onPress={() => choose(next)} /> : null}
          </Empty>
        ) : (
          <View aria-busy={loading} accessibilityLabel={loading ? "Loading agent statistics" : undefined} style={{ gap: 24 }}>
            <Totals data={shown} />
            <Table title="By role" head="Role" rows={shown?.byRole.map((r) => ({ row: r, name: roleName(r.key) }))} width={width} />
            <Table title="By issue" head="Issue" count={shown ? `${shown.byIssue.total} issue${shown.byIssue.total === 1 ? "" : "s"}` : undefined} width={width}
              rows={shown?.byIssue.rows.map((r) => issueCell(repo, r))}
              more={shown && shown.byIssue.total > limit ? { n: Math.min(STATS_PAGE, shown.byIssue.total - limit), onPress: () => setLimit(limit + STATS_PAGE) } : undefined} />
            <Permissions data={shown} />
            {shown ? <Note unpriced={shown.unpriced} /> : null}
          </View>
        )}
      </>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      {compact ? <WindowPills value={p.window} onPick={choose} /> : null}
      <ScrollView style={{ flex: 1 }} onLayout={(e) => setWidth(Math.min(960, e.nativeEvent.layout.width - (compact ? 24 : 48)))}
        contentContainerStyle={{ paddingTop: compact ? 12 : 16, paddingHorizontal: compact ? 12 : 24, paddingBottom: 24 }}
        refreshControl={compact ? <RefreshControl refreshing={updating} onRefresh={pull.start} tintColor={c.foregroundMuted} /> : undefined}>
        <View style={{ width: "100%", maxWidth: 960, alignSelf: "center", gap: 24 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            {compact ? null : <WindowSegments value={p.window} onPick={choose} />}
            {p.repos.length > 1 ? (
              <Press accessibilityRole="button" accessibilityLabel={`Repository: ${repo}. Change`} onPress={() => setPicking(true)}
                style={{ minHeight: 32, paddingHorizontal: 10, borderRadius: 6, borderWidth: 1, borderColor: c.border, flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "500", color: c.foreground }}>{repo}</Text>
                <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
              </Press>
            ) : null}
            <View style={{ flex: 1 }} />
            {shown || updating ? (
              <Text aria-live="polite" style={{ fontSize: 12, color: c.foregroundMuted }}>{updating ? "Updating…" : `Updated ${age(shown!.computedAt)} ago`}</Text>
            ) : null}
          </View>
          {content}
        </View>
      </ScrollView>
      <Sheet title="Repository" open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: 8 }}>
        {p.repos.map((r) => <PickRow key={r} label={r} current={r === repo} onPress={() => { setPicking(false); setLimit(STATS_FIRST); p.onRepo(r); }} />)}
      </Sheet>
    </View>
  );
}

// Pull to refresh asks the server for a fresh read too.
const refreshStatsQuery = async (refetch: () => Promise<unknown>) => {
  forceNext = true;
  try { await refetch(); } finally { forceNext = false; }
};

function issueCell(repo: string, r: IssueRow) {
  if (r.issue === null) return { row: r, name: "No issue", muted: true };
  const url = `https://github.com/${repo}/issues/${r.issue}`;
  return { row: r, name: r.title ?? "", ref: `#${r.issue}`, url, label: `Open issue #${r.issue}, ${spokenCost(r)}` };
}

function WindowSegments({ value, onPick }: { value: StatsWindow; onPick(w: StatsWindow): void }) {
  const { c } = useUi();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Window" style={{ flexDirection: "row", backgroundColor: c.surface2, borderRadius: 8, padding: 2 }}>
      {STATS_WINDOWS.map((w) => {
        const on = w === value;
        return (
          <Press key={w} accessibilityRole="radio" accessibilityState={{ checked: on }} aria-checked={on} onPress={() => onPick(w)} hitSlop={{ top: 4, bottom: 4 }}
            style={{
              height: 28, paddingHorizontal: 12, borderRadius: 6, borderWidth: 1, justifyContent: "center",
              borderColor: on ? c.border : "transparent", backgroundColor: on ? c.surface0 : "transparent",
            }}>
            <Text style={{ fontSize: 13, fontWeight: on ? "600" : "500", color: on ? c.foreground : c.foregroundMuted }}>{w === "all" ? "All" : w}</Text>
          </Press>
        );
      })}
    </View>
  );
}

function WindowPills({ value, onPick }: { value: StatsWindow; onPick(w: StatsWindow): void }) {
  const { c } = useUi();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Window" style={{ flexDirection: "row", gap: 8, padding: 12, borderBottomWidth: 1, borderColor: c.border }}>
      {STATS_WINDOWS.map((w) => {
        const on = w === value;
        return (
          <Press key={w} accessibilityRole="radio" accessibilityState={{ checked: on }} aria-checked={on} onPress={() => onPick(w)} hitSlop={6}
            style={{ height: 32, paddingHorizontal: 12, borderRadius: 16, justifyContent: "center", backgroundColor: on ? c.foreground : c.surface2 }}>
            <Text style={{ fontSize: 13, fontWeight: on ? "600" : "500", color: on ? c.surface0 : c.foreground }}>{w === "all" ? "All" : w}</Text>
          </Press>
        );
      })}
    </View>
  );
}

function Totals({ data }: { data: AgentStats | null }) {
  const { c, compact } = useUi();
  const t = data?.totals;
  const items: [string, string][] = [
    ["Est. cost", t ? money(t.costUsd, t.unpriced) : "–"],
    ["Active time", t ? minutes(t.activeMs) : "–"],
    ["Runs", t ? String(t.runs) : "–"],
    ["Tokens", t ? human(tokenTotal(t)) : "–"],
  ];
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: compact ? 0 : 40, rowGap: 12 }}>
      {items.map(([label, value]) => (
        <View key={label} accessible accessibilityLabel={data ? `${label} ${value}` : undefined} style={{ width: compact ? "50%" : undefined, gap: 2 }}>
          <Text style={{ fontSize: 20, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{value}</Text>
          <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{label}</Text>
        </View>
      ))}
    </View>
  );
}

type Cell = { row: StatsRow; name: string; ref?: string; url?: string; label?: string; muted?: boolean };
const COLUMNS: { head: string; value(r: StatsRow): string; wide?: boolean }[] = [
  { head: "Runs", value: (r) => String(r.runs) },
  { head: "Time", value: (r) => minutes(r.activeMs) },
  { head: "Input", value: (r) => human(r.tokens.input), wide: true },
  { head: "Output", value: (r) => human(r.tokens.output) },
  { head: "Cache read", value: (r) => human(r.tokens.cacheRead) },
  { head: "Cache write", value: (r) => human(r.tokens.cacheWrite + r.tokens.cacheWrite1h), wide: true },
  { head: "Est. cost", value: (r) => money(r.costUsd, r.unpriced) },
];

// rows undefined: loading, three placeholder rows. Wide: a table; compact: two-line rows.
function Table({ title, head, count, rows, width, more }: { title: string; head: string; count?: string; rows?: Cell[]; width: number; more?: { n: number; onPress(): void } }) {
  const { c, compact } = useUi();
  const cols = COLUMNS.filter((col) => width >= 760 || !col.wide);
  if (rows && !rows.length) return null;
  const cellText = (t: string, i: number) => (
    <Text key={i} numberOfLines={1} style={{ width: 72, textAlign: "right", fontSize: 13, fontWeight: i === cols.length - 1 ? "600" : "400", color: c.foreground, fontVariant: TABULAR }}>{t}</Text>
  );
  const name = (cell: Cell) => (
    <View style={{ flex: 1, minWidth: compact ? 0 : 160, flexDirection: "row", gap: 6 }}>
      {cell.ref ? <Text style={{ fontSize: 13, color: c.foregroundMuted, fontVariant: TABULAR }}>{cell.ref}</Text> : null}
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 13, fontWeight: "500", color: cell.muted ? c.foregroundMuted : c.foreground }}>{cell.name}</Text>
    </View>
  );
  const line = (cell: Cell, i: number) => {
    const r = cell.row;
    const body = compact ? (
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {name(cell)}
          <Text style={{ fontSize: 14, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{money(r.costUsd, r.unpriced)}</Text>
        </View>
        <Text numberOfLines={1} style={{ fontSize: 12, color: c.foregroundMuted, fontVariant: TABULAR }}>
          {`${r.runs} run${r.runs === 1 ? "" : "s"} · ${minutes(r.activeMs)} · ${human(r.tokens.output)} out · ${human(r.tokens.cacheRead)} cache read`}
        </Text>
      </View>
    ) : (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 0 }}>{name(cell)}{cols.map((col, j) => cellText(col.value(r), j))}</View>
    );
    const style = { minHeight: compact ? 56 : 44, paddingHorizontal: 12, justifyContent: "center" as const, borderTopWidth: i || !compact ? 1 : 0, borderColor: c.border };
    const label = cell.label ?? rowLabel(cell.ref ? `Issue ${cell.ref} ${cell.name}` : cell.name, r);
    return cell.url ? (
      <Press key={r.key} accessibilityRole="link" accessibilityLabel={label} onPress={() => open(cell.url!)} hover={false} style={style}>{body}</Press>
    ) : <View key={r.key} accessible accessibilityLabel={label} style={style}>{body}</View>;
  };
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: 6 }}>
        <Text accessibilityRole="header" style={{ fontSize: 13, fontWeight: "600", color: c.foregroundMuted }}>{title}</Text>
        {count ? <Text style={{ fontSize: 13, color: c.foregroundMuted, fontVariant: TABULAR }}>{count}</Text> : null}
      </View>
      <View style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: 12, overflow: "hidden" }}>
        {compact ? null : (
          <View style={{ height: 32, paddingHorizontal: 12, flexDirection: "row", alignItems: "center" }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 160, fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{head}</Text>
            {cols.map((col) => <Text key={col.head} numberOfLines={1} style={{ width: 72, textAlign: "right", fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{col.head}</Text>)}
          </View>
        )}
        {rows ? rows.map(line) : [0, 1, 2].map((i) => (
          <View key={i} style={{ height: compact ? 56 : 44, paddingHorizontal: 12, justifyContent: "center", borderTopWidth: i || !compact ? 1 : 0, borderColor: c.border }}>
            <View style={{ height: 12, width: `${60 - i * 10}%`, borderRadius: 4, backgroundColor: c.surface2 }} />
          </View>
        ))}
      </View>
      {more ? (
        <Pressable accessibilityRole="button" accessibilityLabel={`Show ${more.n} more issues`} onPress={more.onPress} style={{ alignSelf: "flex-start", minHeight: 32, justifyContent: "center" }}>
          <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted, textDecorationLine: "underline" }}>Show {more.n} more</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

/* ---------- Permission reviews (8.5) ---------- */

// null rate (nothing asked) reads "–", never NaN.
const pct = (x: number | null) => (x === null ? "–" : `${Math.round(x * 100)}%`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

// Manual = the agent's request waited for the maintainer, or only the unattended-allow answered it.
function Permissions({ data }: { data: AgentStats | null }) {
  const { c, compact } = useUi();
  const p = data?.permissions;
  if (!data) return null;
  const head = (
    <Text accessibilityRole="header" style={{ fontSize: 13, fontWeight: "600", color: c.foregroundMuted }}>Permission reviews</Text>
  );
  if (!p || !p.total.requests) {
    return (
      <View style={{ gap: 8 }}>
        {head}
        <Text style={{ fontSize: 13, color: c.foregroundMuted }}>No permission requests recorded in this window.</Text>
      </View>
    );
  }
  const line = (name: string, r: PermissionStats["total"], key: string) => {
    const text = `${plural(r.requests, "request")} · manual ${plural(r.manual, "request")} (${pct(r.manualRate)}) · ${r.manualRuns}/${plural(r.runs, "run")} (${pct(r.runRate)})`;
    return (
      <View key={key} accessible accessibilityLabel={`${name}: ${text}`}
        style={{ minHeight: compact ? 56 : 44, paddingHorizontal: 12, justifyContent: "center", borderTopWidth: 1, borderColor: c.border }}>
        {compact ? (
          <>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, fontWeight: "500", color: c.foreground }}>{name}</Text>
              <Text style={{ fontSize: 14, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{pct(r.manualRate)}</Text>
            </View>
            <Text numberOfLines={1} style={{ fontSize: 12, color: c.foregroundMuted, fontVariant: TABULAR }}>{`${plural(r.requests, "request")} · ${r.manual} manual · runs ${r.manualRuns}/${r.runs} (${pct(r.runRate)})`}</Text>
          </>
        ) : (
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 160, fontSize: 13, fontWeight: "500", color: c.foreground }}>{name}</Text>
            {[String(r.requests), String(r.manual), pct(r.manualRate), `${r.manualRuns}/${r.runs}`, pct(r.runRate)].map((t, i) => (
              <Text key={i} numberOfLines={1} style={{ width: 72, textAlign: "right", fontSize: 13, fontWeight: i === 2 ? "600" : "400", color: c.foreground, fontVariant: TABULAR }}>{t}</Text>
            ))}
          </View>
        )}
      </View>
    );
  };
  const heads = ["Requests", "Manual", "Manual %", "Runs", "Run %"];
  const box = (title: string, first: string, rows: ReactNode) => (
    <View style={{ gap: 8 }}>
      <Text accessibilityRole="header" style={{ fontSize: 13, fontWeight: "600", color: c.foregroundMuted }}>{title}</Text>
      <View style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: 12, overflow: "hidden" }}>
        {compact ? null : (
          <View style={{ height: 32, paddingHorizontal: 12, flexDirection: "row", alignItems: "center" }}>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 160, fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{first}</Text>
            {heads.map((h) => <Text key={h} numberOfLines={1} style={{ width: 72, textAlign: "right", fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{h}</Text>)}
          </View>
        )}
        {rows}
      </View>
    </View>
  );
  return (
    <View style={{ gap: 24 }}>
      <View style={{ gap: 8 }}>
        {head}
        <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: compact ? 0 : 40, rowGap: 12 }}>
          {([["Manual per request", pct(p.total.manualRate)], ["Manual per run", pct(p.total.runRate)], ["Requests", String(p.total.requests)], ["Runs asked", `${p.total.manualRuns}/${p.total.runs}`]] as const).map(([label, value]) => (
            <View key={label} accessible accessibilityLabel={`${label} ${value}`} style={{ width: compact ? "50%" : undefined, gap: 2 }}>
              <Text style={{ fontSize: 20, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{value}</Text>
              <Text style={{ fontSize: 12, fontWeight: "500", color: c.foregroundMuted }}>{label}</Text>
            </View>
          ))}
        </View>
      </View>
      {box("Reviews by day", "Day", p.byDay.map((r) => line(r.day, r, r.day)))}
      {box("Reviews by role", "Role", p.byRole.map((r) => line(roleName(r.role), r, r.role)))}
      {p.top.length ? (
        <View style={{ gap: 8 }}>
          <Text accessibilityRole="header" style={{ fontSize: 13, fontWeight: "600", color: c.foregroundMuted }}>Top asking commands</Text>
          <View style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: 12, overflow: "hidden" }}>
            {p.top.map((t, i) => (
              <View key={t.command} accessible accessibilityLabel={`${t.command}: asked ${plural(t.count, "time")}, for example ${t.example}`}
                style={{ minHeight: 44, paddingHorizontal: 12, paddingVertical: 6, justifyContent: "center", borderTopWidth: i ? 1 : 0, borderColor: c.border }}>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <Text numberOfLines={1} style={{ flex: 1, fontSize: 13, fontWeight: "500", color: c.foreground, fontFamily: MONO }}>{t.command}</Text>
                  <Text style={{ fontSize: 13, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{t.count}</Text>
                </View>
                {t.example && t.example !== t.command ? <Text numberOfLines={1} style={{ fontSize: 12, color: c.foregroundMuted, fontFamily: MONO }}>{t.example}</Text> : null}
              </View>
            ))}
          </View>
        </View>
      ) : null}
    </View>
  );
}

function Note({ unpriced }: { unpriced: boolean }) {
  const { c } = useUi();
  const line = (t: ReactNode) => <Text style={{ fontSize: 12, color: c.foregroundMuted }}>{t}</Text>;
  return (
    <View style={{ gap: 4 }}>
      {line("Est. cost is what these tokens would cost at API list prices. It is not a bill: a subscription is not charged per token.")}
      {line("Time is active time, without pauses over 30 minutes. Read from the Claude Code and Codex transcripts on this Paseo host; Antigravity (agy) runs are not counted.")}
      {unpriced ? line(<>* Some tokens are for a model without a price. Add it under <Text style={{ fontFamily: MONO }}>stats.prices</Text> in <Text style={{ fontFamily: MONO }}>.github/apm.yml</Text>.</>) : null}
    </View>
  );
}

/* ---------- The PR summary's Agents section (8.4) ---------- */

// Started when the summary opens, beside the summary's own query, so a slow read never holds it back.
export function usePrAgents(repo: string, pr: number, enabled: boolean) {
  const fetch = useRpc(agentStats);
  return useQuery({ queryKey: [...STATS_KEY, "pr", repo, pr], queryFn: () => fetch({ repo, window: "all", pr, refresh: forceNext || undefined }), enabled, retry: false });
}

// Left out when there are no runs, no checkout or an error: the Stats view says why figures are missing.
export function PrAgents({ data }: { data: Result | undefined }) {
  const { c } = useUi();
  if (data?.status !== "ok" || data.totals.runs === 0) return null;
  const t = data.totals;
  const small = { fontSize: 12, fontVariant: TABULAR } as const;
  return (
    <View style={{ gap: 4 }}>
      <Text accessibilityRole="header" style={{ fontSize: 12, fontWeight: "600", color: c.foregroundMuted }}>Agents</Text>
      <Text style={{ ...small, color: c.foregroundMuted }}>{`${money(t.costUsd, t.unpriced)} est. · ${minutes(t.activeMs)} · ${t.runs} run${t.runs === 1 ? "" : "s"}`}</Text>
      {data.byRole.map((r) => (
        <View key={r.key} accessible accessibilityLabel={rowLabel(roleName(r.key), r)} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text style={{ ...small, color: c.foreground }}>{roleName(r.key)}</Text>
          <Text style={{ ...small, flex: 1, color: c.foregroundMuted }}>{`${r.runs} run${r.runs === 1 ? "" : "s"} · ${minutes(r.activeMs)}`}</Text>
          <Text style={{ ...small, fontWeight: "600", color: c.foreground }}>{money(r.costUsd, r.unpriced)}</Text>
        </View>
      ))}
    </View>
  );
}

/* ---------- Settings: Agent statistics (8.6) ---------- */

export function StatsSettings({ repos, value, errors, gen, onChange }: { repos: string[]; value: Record<string, string>; errors: Record<string, string>; gen: number; onChange(v: Record<string, string>): void }) {
  const { c } = useUi();
  const fetch = useRpc(statsCheckouts);
  const q = useQuery({ queryKey: ["apm", "stats-checkouts", repos.join()], queryFn: () => fetch({}) });
  // Where the checkout is found: a status line under the field, not advice.
  const status = (repo: string) => {
    const found = q.data?.checkouts.find((x) => x.repo === repo);
    if (!found) return q.isLoading ? "Looking for a checkout…" : undefined;
    if (!found.path) return "No checkout found on this host";
    return found.source === "settings" ? `Using ${found.path}` : found.source === "registry" ? `From this machine's repository list: ${found.path}` : `From the Paseo workspace ${found.path}`;
  };
  return (
    <SettingGroup title="Agent statistics">
      {repos.map((repo) => {
        const t = status(repo);
        return (
          <SettingRow key={repo} label={repo} error={errors[repo]} mono
            note={t ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{t}</Text> : null}>
            <SettingInput label={`Checkout path of ${repo}`} value={value[repo] ?? ""} resetKey={gen} placeholder="Found automatically" mono invalid={!!errors[repo]}
              onChangeText={(t2) => onChange({ ...value, [repo]: t2 })} />
          </SettingRow>
        );
      })}
    </SettingGroup>
  );
}

// Unused paths are dropped, so a removed repository leaves nothing behind.
export const cleanCheckouts = (value: Record<string, string>, repos: string[]) =>
  Object.fromEntries(Object.entries(value).map(([r, p]) => [r, p.trim()] as const).filter(([r, p]) => p && repos.includes(r)));
