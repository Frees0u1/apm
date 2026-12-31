// The Eva group of the Stats view (docs/design.md 13.3 items 2 to 6, 13.5, 13.7): "Quality and recovery" with Quality, Review outcomes,
// CI recovery, Person work and Failure ranking. It reads `apm.eva` on its own, so a failure of that read stays in this group and
// the rest of the view is untouched. The figures come from the pure models of client/stats-eva.ts.
import { type ReactNode } from "react";
import { Text, View } from "react-native";
import { age } from "./format";
import { useT, type MessageKey, type Translate } from "./i18n/index.ts";
import { Btn, InlineError, IssueLink, Skeleton, TABULAR, useUi } from "./kit";
import type { ViewWindow } from "./stats-bounds.ts";
import {
  ciModel, coverageText, emptySections, evaUpdated, failuresModel, personModel, qualityModel, reviewModel,
  type EvaFigure, type EvaSection, type EvaView, type FailureRow, type PersonRow, type QualityModel, type ReviewCell,
} from "./stats-eva.ts";
import { labelWithDefinition, type TipId } from "./stats-kpis.ts";
import { EmptyLine, Panel, Section, StatsTip } from "./StatsSections";
import { optical, radius, space, type } from "./tokens";

const SECTIONS: EvaSection[] = ["quality", "reviews", "ci", "person", "failures"];

/* ---------- Figures ---------- */

// What a screen reader reads for a figure: label, value, denominator line and change, then the definition of its section tip.
function figureLabel(f: EvaFigure, tip: TipId, window: ViewWindow, t: Translate): string {
  const text = f.denom ? t("stats.tile.a11y", { label: f.label, text: f.value, denom: f.denom }) : t("stats.eva.a11y.figure", { label: f.label, text: f.value });
  return labelWithDefinition(f.change ? `${text}, ${t("stats.eva.a11y.change", { change: f.change })}` : text, tip, window, t);
}

function Figure({ f, tip, window }: { f: EvaFigure; tip: TipId; window: ViewWindow }) {
  const { c, compact } = useUi();
  const t = useT();
  const value = f.warn ? c.statusWarning : c.foreground;
  const change = f.good ? c.statusSuccess : c.foregroundMuted;
  return (
    <View accessible accessibilityLabel={figureLabel(f, tip, window, t)} style={{ flexGrow: 1, flexBasis: compact ? "45%" : "22%", minWidth: compact ? 120 : 140, gap: optical }}>
      <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{f.label}</Text>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space[2], flexWrap: "wrap" }}>
        <Text numberOfLines={1} style={{ fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: "600", color: value, fontVariant: TABULAR }}>{f.value}</Text>
        {f.change ? <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: change, fontVariant: TABULAR }}>{f.change}</Text> : null}
      </View>
      {f.denom ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{f.denom}</Text> : null}
    </View>
  );
}

const FIGURE_ROW = { flexDirection: "row", flexWrap: "wrap", gap: space[3] } as const;

/* ---------- 2. Quality ---------- */

function QualityPanel({ m, window }: { m: QualityModel; window: ViewWindow }) {
  const { c } = useUi();
  const t = useT();
  const fill = { success: c.statusSuccess, warning: c.statusWarning, danger: c.statusDanger, muted: c.foregroundMuted };
  const total = m.segments.reduce((n, s) => n + s.count, 0);
  const label = labelWithDefinition(m.a11y, "quality", window, t);
  return (
    <View style={{ gap: space[3] }}>
      <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{m.cohortText}</Text>
      <View accessible accessibilityLabel={label} style={{ gap: space[2] }}>
        <View style={{ flexDirection: "row", height: 12, borderRadius: radius.control, overflow: "hidden", backgroundColor: c.surface2 }}>
          {m.segments.map((s) => <View key={s.key} style={{ flexGrow: s.count, flexBasis: 0, backgroundColor: fill[s.tone], opacity: s.tone === "muted" ? 0.5 : 1 }} />)}
        </View>
        {total > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space[3], rowGap: optical }}>
            {m.segments.map((s) => (
              <View key={s.key} style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
                <View style={{ width: 8, height: 8, borderRadius: radius.pill, backgroundColor: fill[s.tone] }} />
                <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{s.label}</Text>
                <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{s.count}</Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
      <View style={FIGURE_ROW}>{m.rates.map((f) => <Figure key={f.key} f={f} tip="quality" window={window} />)}</View>
    </View>
  );
}

/* ---------- 3. Review outcomes ---------- */

function ReviewCells({ name, cells, window }: { name: string; cells: ReviewCell[]; window: ViewWindow }) {
  const { c, compact } = useUi();
  const t = useT();
  const label = labelWithDefinition(t("stats.eva.review.rowA11y", { row: name, cells: cells.map((x) => `${x.label} ${x.count}`).join(", ") }), "reviews", window, t);
  return (
    <View accessible accessibilityLabel={label} style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "flex-start" : "center", gap: compact ? space[1] : space[3] }}>
      <Text style={{ width: compact ? undefined : 84, fontSize: type.body.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{name}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[4] }}>
        {cells.map((x) => (
          <View key={x.key} style={{ gap: optical, minWidth: 64 }}>
            <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: x.warn ? c.statusWarning : c.foreground, fontVariant: TABULAR }}>{x.count}</Text>
            <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{x.label}</Text>
          </View>
        ))}
      </View>
    </View>
  );
}

/* ---------- 5. Person work ---------- */

function PersonTable({ rows, window }: { rows: PersonRow[]; window: ViewWindow }) {
  const { c, compact } = useUi();
  const t = useT();
  const cols = rows[0]?.cells ?? [];
  // Four columns share the width a phone has left after the row name, so a head never runs into the next one.
  const head = { width: compact ? 58 : 72, textAlign: "right", fontSize: compact ? type.caption.fontSize : type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted } as const;
  return (
    <View style={{ gap: optical }}>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <View style={{ flex: 1, minWidth: compact ? 0 : 100 }} />
        {cols.map((x) => <Text key={x.key} numberOfLines={1} style={head}>{x.label}</Text>)}
      </View>
      {rows.map((r, i) => (
        <View key={r.key} accessible accessibilityLabel={labelWithDefinition(t("stats.eva.person.rowA11y", { row: r.label, cells: r.cells.map((x) => `${x.label} ${x.count}`).join(", ") }), "person", window, t)}
          style={{ flexDirection: "row", alignItems: "center", minHeight: 28, borderTopWidth: i ? 1 : 0, borderColor: c.border }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: compact ? 0 : 100, fontSize: type.body.fontSize, color: c.foreground }}>{r.label}</Text>
          {r.cells.map((x) => <Text key={x.key} style={{ ...head, fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{x.count}</Text>)}
        </View>
      ))}
    </View>
  );
}

/* ---------- 6. Failure ranking ---------- */

function FailureRowView({ r, repo, first }: { r: FailureRow; repo: string; first: boolean }) {
  const { c } = useUi();
  const t = useT();
  return (
    <View style={{ paddingVertical: space[2], borderTopWidth: first ? 0 : 1, borderColor: c.border, gap: space[1] }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", columnGap: space[2], rowGap: optical }}>
        <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foreground }}>{r.label}</Text>
        <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{r.tier}</Text>
        {r.recurring ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.statusWarning }}>{t("stats.eva.failures.recurring")}</Text> : null}
        <View style={{ flex: 1 }} />
        <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{r.rateText}</Text>
      </View>
      <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ height: 4, borderRadius: radius.pill, backgroundColor: c.surface2, overflow: "hidden" }}>
        <View style={{ width: `${Math.round(r.share * 100)}%`, height: 4, backgroundColor: r.recurring ? c.statusWarning : c.foregroundMuted }} />
      </View>
      {r.unknownCause ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("stats.eva.failures.unknownCause")}</Text> : null}
      {r.links.map((l) => <IssueLink key={l.issue} repo={repo} number={l.issue} title={l.title} size="meta" />)}
      {r.more > 0 ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("stats.eva.failures.more", { count: r.more })}</Text> : null}
    </View>
  );
}

/* ---------- The group ---------- */

type EvaGroupProps = { view: EvaView; window: ViewWindow; repo: string; keptAt: number | null; onRetry(): void };

// The five sections of a whole read. Each shows its own empty line when it has nothing, unless every section is empty: then the
// group shows one line.
function Sections({ eva, window, repo }: { eva: Extract<EvaView, { kind: "figures" }>["eva"]; window: ViewWindow; repo: string }) {
  const t = useT();
  const empty = emptySections(eva);
  const quality = qualityModel(eva, t);
  const reviews = reviewModel(eva, t);
  const ci = ciModel(eva, t);
  const person = personModel(eva, t);
  const failures = failuresModel(eva, t);
  const panel = (id: EvaSection, tip: TipId, title: string, emptyKey: MessageKey, body: ReactNode) => (
    <Section key={id} tip={tip} window={window} title={title}>
      <Panel>{empty[id] ? <EmptyLine text={t(emptyKey)} /> : body}</Panel>
    </Section>
  );
  const recoveryBox = (figures: EvaFigure[], tip: TipId) => <View style={FIGURE_ROW}>{figures.map((f) => <Figure key={f.key} f={f} tip={tip} window={window} />)}</View>;
  return (
    <>
      {panel("quality", "quality", t("stats.eva.quality"), "stats.eva.quality.empty", quality ? <QualityPanel m={quality} window={window} /> : null)}
      {panel("reviews", "reviews", t("stats.eva.reviews"), "stats.eva.review.empty", reviews ? (
        <View style={{ gap: space[3] }}>
          <ReviewCells name={t("stats.eva.review.reviewer")} cells={reviews.reviewer} window={window} />
          <ReviewCells name={t("stats.eva.review.verifier")} cells={reviews.verifier} window={window} />
          {reviews.missing > 0 ? <ReviewCells name={t("stats.eva.review.missing")} cells={[{ key: "missing", label: t("stats.eva.review.missing"), count: reviews.missing, warn: true }]} window={window} /> : null}
          <MutedLine text={reviews.denom} />
        </View>
      ) : null)}
      {panel("ci", "ci", t("stats.eva.ci"), "stats.eva.ci.empty", ci ? (
        <View style={{ gap: space[3] }}>
          {recoveryBox(ci.figures, "ci")}
          <MutedLine text={ci.counts} />
        </View>
      ) : null)}
      {panel("person", "person", t("stats.eva.person"), "stats.eva.person.empty", person ? (
        <View style={{ gap: space[3] }}>
          {recoveryBox([person.ratio], "person")}
          {person.table.length ? <PersonTable rows={person.table} window={window} /> : null}
          {recoveryBox(person.recovery, "person")}
        </View>
      ) : null)}
      {panel("failures", "failures", t("stats.eva.failures"), "stats.eva.failures.empty", failures ? (
        <View>
          <MutedLine text={failures.header} />
          {failures.rows.map((r, i) => <FailureRowView key={r.key} r={r} repo={repo} first={i === 0} />)}
        </View>
      ) : null)}
    </>
  );
}

// A failure that stays in the group (13.7): the error text and its Retry button (Stats › Retry Eva figures).
function EvaRetry({ text, onRetry }: { text: string; onRetry(): void }) {
  const t = useT();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
      <View style={{ flexShrink: 1 }}><InlineError text={text} /></View>
      <Btn kind="secondary" label={t("common.retry")} a11y={t("stats.eva.retryA11y")} onPress={onRetry} />
    </View>
  );
}

function MutedLine({ text }: { text: string }) {
  const { c } = useUi();
  return <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{text}</Text>;
}

// The group (13.3 items 2 to 6): the heading row, then the body of its state (13.7). `keptAt` marks figures that an earlier read
// left; a saved server read (`stale`) says when it was computed.
export function EvaGroup({ view, window, repo, keptAt, onRetry }: EvaGroupProps) {
  const { c } = useUi();
  const t = useT();
  if (view.kind === "hidden") return null;
  const eva = view.kind === "figures" ? view.eva : null;
  const error = view.kind === "failed" || view.kind === "figures" || view.kind === "partial" ? view.error : null;
  // Kept figures say they are old where "updated" would say when they were computed (a saved server read has its own computedAt).
  const updated = eva && keptAt === null ? evaUpdated(eva.computedAt, t) : null;
  let body: ReactNode;
  if (view.kind === "loading") {
    body = (
      <View aria-busy accessibilityLabel={t("stats.eva.loadingA11y")} style={{ gap: space[3] }}>
        {SECTIONS.map((s) => <Skeleton key={s} h={96} r={radius.panel} />)}
      </View>
    );
  } else if (view.kind === "unavailable") {
    body = (
      <Panel>
        <Text accessibilityRole="header" style={{ fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{t("stats.eva.unavailable.title")}</Text>
        <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("stats.eva.unavailable.text")}</Text>
      </Panel>
    );
  } else if (view.kind === "failed") {
    body = null;
  } else if (view.kind === "partial") {
    // One Retry: a later failed read shows its error in the same row as the limit notice.
    const stop = t("stats.eva.partial", { reason: view.reason });
    body = <EvaRetry text={view.error ? `${t("stats.eva.failed", { error: view.error })} ${stop}` : stop} onRetry={onRetry} />;
  } else {
    body = view.empty ? <Panel><EmptyLine text={t("stats.eva.empty")} /></Panel> : <Sections eva={view.eva} window={window} repo={repo} />;
  }
  return (
    <View style={{ gap: space[3] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] }}>
        <Text accessibilityRole="header" style={{ fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: "600", color: c.foreground }}>{t("stats.eva")}</Text>
        <StatsTip tip="eva" window={window} coverage={coverageText(eva, t)} />
        <View style={{ flex: 1 }} />
        {keptAt !== null ? <Text accessibilityRole="text" style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{t("stats.eva.kept", { age: age(new Date(keptAt).toISOString()) })}</Text> : null}
        {updated ? <Text aria-live="polite" style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{updated}</Text> : null}
      </View>
      {error && view.kind !== "partial" ? <EvaRetry text={t("stats.eva.failed", { error })} onRetry={onRetry} /> : null}
      {body}
    </View>
  );
}
