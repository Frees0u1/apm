// The sections of the Stats view that docs/design.md 13.3 adds or changes: the section heading with its info tip, Delivery by day and
// Where the cost went. Figures come from the pure models in client/stats-kpis.ts.
import { Icon } from "@getpaseo/plugin/client/ui";
import { useId, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import type { AgentStats, DeliveryStats, IssueRow } from "../shared/stats.ts";
import { minutes, money } from "../shared/stats-view.mjs";
import { getLanguage, useT } from "./i18n/index.ts";
import { Btn, InfoTip, InlineError, IssueLink, TABULAR, useUi } from "./kit";
import type { ViewWindow } from "./stats-bounds.ts";
import { barsText, dayLabel, deliveryDays, issuesShown, mergeIssueRows, tipContent, tipText, trendPath, type DayRow, type TipId } from "./stats-kpis.ts";
import { optical, radius, space, type } from "./tokens";

const roleName = (k: string) => k.charAt(0).toUpperCase() + k.slice(1);

// The info tip of a hero tile or a section heading (docs/design.md 13.8): the one site of Stats › Definition.
export function StatsTip({ tip, window, coverage }: { tip: TipId; window: ViewWindow; coverage?: string }) {
  const t = useT();
  return <InfoTip id={`tip-${tip}`} content={tipContent(tip, window, t, coverage)} />;
}

// A section: its heading with the info tip right after the text, and the definition as the accessible description of the whole.
export function Section({ tip, window, title, children }: { tip: TipId; window: ViewWindow; title: string; children: ReactNode }) {
  const { c } = useUi();
  const t = useT();
  // react-native-web maps `nativeID` to the element id and reads `aria-describedby` (its types do not list it), while a hint on a
  // plain container is not read. So the definition is a hidden Text that the section points to.
  const id = `section-${useId()}`;
  const describedBy: Record<string, string> = { "aria-describedby": id };
  return (
    <View {...describedBy} style={{ gap: space[2] }}>
      <Text nativeID={id} style={{ display: "none" }}>{tipText(tipContent(tip, window, t), t)}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
        <Text accessibilityRole="header" style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{title}</Text>
        <StatsTip tip={tip} window={window} />
      </View>
      {children}
    </View>
  );
}

export function Panel({ children, pad = true }: { children: ReactNode; pad?: boolean }) {
  const { c, compact } = useUi();
  return <View style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: c.border, borderRadius: radius.panel, overflow: "hidden", ...(pad ? { padding: compact ? space[3] : space[4] } : null) }}>{children}</View>;
}

export const EmptyLine = ({ text }: { text: string }) => {
  const { c } = useUi();
  return <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{text}</Text>;
};

/* ---------- Delivery by day ---------- */

const BARS_H = 72;
const LINE_H = 28;

// One line over the width of the chart column, as inline SVG through the host Icon clipped to its box like the tile trend. Each point
// sits over the bar of its day (slots); the line joins the days that have a figure.
function DayLine({ points, color, width }: { points: (number | null)[]; color: string; width: number }) {
  const d = width > 0 ? trendPath(points, width, LINE_H, true) : "";
  if (!d) return <View style={{ width: "100%", height: LINE_H }} />;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${LINE_H}" preserveAspectRatio="xMidYMid meet"><path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width, height: LINE_H, overflow: "hidden", alignItems: "center", justifyContent: "center" }}>
      <Icon icon={{ svg }} size={width} />
    </View>
  );
}

function DayBars({ points, days, locale }: { points: (number | null)[]; days: string[]; locale: string }) {
  const { c } = useUi();
  const max = Math.max(1, ...points.map((p) => p ?? 0));
  const edge = { fontSize: type.caption.fontSize, color: c.foregroundMuted, fontVariant: TABULAR } as const;
  return (
    <View style={{ gap: space[1] }}>
      <View style={{ flexDirection: "row", height: BARS_H, alignItems: "flex-end" }}>
        {points.map((p, i) => (
          <View key={days[i] ?? i} style={{ flex: 1, height: BARS_H, alignItems: "center", justifyContent: "flex-end" }}>
            {p ? <View style={{ width: "60%", maxWidth: 24, height: Math.max(2, Math.round((p / max) * BARS_H)), backgroundColor: c.foregroundMuted, borderTopLeftRadius: optical, borderTopRightRadius: optical }} /> : null}
          </View>
        ))}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between" }}>
        <Text style={edge}>{days.length ? dayLabel(days[0], locale) : ""}</Text>
        <Text style={edge}>{days.length > 1 ? dayLabel(days[days.length - 1], locale) : ""}</Text>
      </View>
    </View>
  );
}

function DayRowView({ row, days, definition, locale, first }: { row: DayRow; days: string[]; definition: string; locale: string; first: boolean }) {
  const { c, compact } = useUi();
  const t = useT();
  const [width, setWidth] = useState(0);
  const tone = row.good ? c.statusSuccess : c.foregroundMuted;
  const summary = row.change ? t("stats.delivery.rowA11yChange", { label: row.label, text: row.text, change: row.change }) : t("stats.delivery.rowA11y", { label: row.label, text: row.text });
  const label = t("stats.a11y.withDefinition", { text: summary, definition });
  const chart = row.chart === null ? null : (
    <View onLayout={(e) => setWidth(Math.floor(e.nativeEvent.layout.width))} style={{ flex: compact ? undefined : 1, minWidth: 0, width: compact ? "100%" : undefined }}>
      {row.chart === "bars"
        ? <View accessible accessibilityLabel={t("stats.a11y.withDefinition", { text: t("stats.delivery.barsA11y", { label: row.label, days: barsText(days, row.points, locale) }), definition })}><DayBars points={row.points} days={days} locale={locale} /></View>
        : <DayLine points={row.points} color={tone} width={width} />}
    </View>
  );
  const figures = (
    <>
      <Text numberOfLines={1} style={{ minWidth: compact ? 0 : 84, textAlign: "right", fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{row.text}</Text>
      <Text numberOfLines={1} style={{ minWidth: compact ? 0 : 56, textAlign: "right", fontSize: type.meta.fontSize, fontWeight: "500", color: tone, fontVariant: TABULAR }}>{row.change ?? " "}</Text>
    </>
  );
  const title = <Text numberOfLines={1} style={{ width: compact ? undefined : 150, flex: compact ? 1 : undefined, fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{row.label}</Text>;
  return (
    <View accessible={row.chart !== "bars"} accessibilityLabel={row.chart === "bars" ? undefined : label}
      style={{ paddingVertical: space[2], borderTopWidth: first ? 0 : 1, borderColor: c.border, gap: space[2] }}>
      {compact ? (
        <>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space[2] }}>{title}{figures}</View>
          {chart}
        </>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>{title}{chart ?? <View style={{ flex: 1 }} />}{figures}</View>
      )}
    </View>
  );
}

// Delivery by day (13.3 item 1). With an older CLI (no `days`) the section is not shown. Last day keeps one row, with no chart.
export function DeliveryByDay({ delivery, window }: { delivery: DeliveryStats; window: ViewWindow }) {
  const t = useT();
  const model = deliveryDays(delivery, window, t);
  if (!model) return null;
  const content = tipContent("delivery", window, t);
  const definition = tipText(content, t);
  const locale = getLanguage();
  return (
    <Section tip="delivery" window={window} title={t("stats.delivery")}>
      <Panel>
        {model.empty ? <EmptyLine text={t("stats.delivery.empty")} /> : model.rows.map((row, i) => <DayRowView key={row.key} row={row} days={model.days} definition={definition} locale={locale} first={i === 0} />)}
      </Panel>
    </Section>
  );
}

/* ---------- Where the cost went ---------- */

const costLabel = (r: { costUsd: number; unpriced: boolean }) => money(r.costUsd, r.unpriced);

function RoleRows({ data }: { data: AgentStats }) {
  const { c } = useUi();
  const t = useT();
  return (
    <>
      {data.byRole.map((r, i) => (
        <View key={r.key} style={{ paddingVertical: space[2], borderTopWidth: i ? 1 : 0, borderColor: c.border, gap: optical }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: space[2] }}>
            <Text numberOfLines={1} style={{ flex: 1, fontSize: type.body.fontSize, color: c.foreground }}>{roleName(r.key)}</Text>
            <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{costLabel(r)}</Text>
          </View>
          <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{t("stats.prAgents.row", { runs: t("stats.runs", { count: r.runs }), time: minutes(r.activeMs) })}</Text>
        </View>
      ))}
    </>
  );
}

function IssueRows({ repo, rows }: { repo: string; rows: IssueRow[] }) {
  const { c } = useUi();
  const t = useT();
  return (
    <>
      {rows.map((r, i) => (
        <View key={r.issue ?? "none"} style={{ paddingVertical: space[2], borderTopWidth: i ? 1 : 0, borderColor: c.border, flexDirection: "row", alignItems: "baseline", gap: space[2] }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            {r.issue === null ? <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{t("stats.byIssue.none")}</Text> : <IssueLink repo={repo} number={r.issue} title={r.title} />}
          </View>
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{costLabel(r)}</Text>
        </View>
      ))}
    </>
  );
}

type MoreIssues = { rows: IssueRow[]; busy: boolean; error: string | null; enabled: boolean; load(): void };

// Where the cost went (13.3 item 9): By role and By issue side by side, one above the other on a phone. Show more adds a page of
// issues with the bounds of the first page, and is gone when every issue is on the list.
export function CostBreakdown({ data, repo, window, more }: { data: AgentStats; repo: string; window: ViewWindow; more: MoreIssues }) {
  const { c, compact } = useUi();
  const t = useT();
  const rows = mergeIssueRows(data.byIssue.rows, more.rows);
  const shown = issuesShown(rows);
  const list = (head: string, children: ReactNode, foot?: ReactNode) => (
    <View style={{ flex: compact ? undefined : 1, minWidth: 0 }}>
      <Panel>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, marginBottom: space[1] }}>{head}</Text>
        {children}
        {foot}
      </Panel>
    </View>
  );
  return (
    <Section tip="costWent" window={window} title={t("stats.costWent")}>
      {data.totals.runs === 0 ? <Panel><EmptyLine text={t("stats.costWent.empty")} /></Panel> : (
        <View style={{ flexDirection: compact ? "column" : "row", gap: space[3], alignItems: "flex-start" }}>
          {list(t("stats.byRole"), <RoleRows data={data} />)}
          {list(t("stats.byIssue.count", { n: shown, count: data.byIssue.total }), <IssueRows repo={repo} rows={rows} />,
            shown < data.byIssue.total && more.enabled ? (
              <View style={{ gap: space[2], alignItems: "flex-start", marginTop: space[2] }}>
                {more.error ? <InlineError text={more.error} onRetry={more.load} /> : null}
                <Btn kind="quiet" label={t("stats.byIssue.more")} a11y={t("stats.byIssue.moreA11y")} disabled={more.busy} onPress={more.load} />
              </View>
            ) : null)}
        </View>
      )}
    </Section>
  );
}
