import { FlatList, Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, Platform, RefreshControl, Text, View, type ScrollView as NativeScrollView, type ViewStyle } from "react-native";
import { keyOf } from "../shared/contracts";
import { useT } from "./i18n";
import { useAnimatedValue, useCardMotion, useEnter, useFlowScroll, usePresence, type Entry } from "./motion";
import { Banner, HAIRLINE, LoadError, open, TABULAR, UiContext, useUi, Press, Skeleton, Slot } from "./kit";
import { DropGlow, StateMark } from "./Marks";
import { useUserRefresh } from "./refresh";
import { cachedTone, hoverStep, MANUAL_FAMILY, mutedOn, type Family, type Tone } from "./tint";
import { type StateShape } from "./state-icon";
import { boardSurfaces, optical, radius, space, type } from "./tokens";
import { ReposContext } from "./board-context";

type RepoError = { repo: string; message: string };

/* ---------- Board layout: columns side by side (wide) or one column with a pill switcher (compact) ---------- */

// A column across every lane. has(repo): the column is a state of that repository's workflow (default: yes).
// target(repo) and zone(repo, …): the drop highlight and the drop zone, per lane, since a card only moves inside its
// own repository.
// family: the column's state color family (client/tint.ts), null for a neutral column; its cells take that tone in
// every lane.
type Col<T> = {
  key: string; title: string; items: T[]; family: Family | null;
  // name: the state label when the title is its plain name (shown as the tooltip); shape: the state icon's shape.
  name?: string; shape?: StateShape;
  // A section that is not a state (Tasks: Trackers): no state mark in its header or pill. It has no zone, so nothing drops in it.
  plain?: boolean;
  has?(repo: string): boolean; target?(repo: string): boolean; zone?(repo: string, children: ReactNode): ReactNode;
};
type BoardQuery = { isLoading: boolean; error: unknown; data: { errors: RepoError[] } | undefined; refetch(): unknown };

const GAP = space[4];

// Repository lanes (docs/design.md section 7): columns across, one lane per repository down, each with its supervisor.
// Wide: one board that scrolls both ways; the column headers stick to the top and each lane header to the left edge.
// Compact: one column at a time (pill switcher), split into a section per repository.
export function Board<T extends { repo: string; number: number }>(p: {
  cols: Col<T>[]; width: number; noun: "issues" | "prs"; query: BoardQuery; picked?: string; onPick(k: string): void; render(t: T): ReactNode;
  // Shown instead of the columns when the read succeeded and no repository has an item.
  empty?: ReactNode;
  // A Move-sheet move landed in this column (a new object per move): the wide board scrolls to it when it is off screen.
  reveal?: { col: string };
}) {
  const ui = useUi();
  const t = useT();
  const { c, compact } = ui;
  const noun = t(`board.noun.${p.noun}`);
  const repos = useContext(ReposContext);
  const { canvas, card } = boardSurfaces(ui.base);
  // Text that sits on the canvas itself (headers, counts, notes) reads at 4.5:1 on the canvas and the card.
  const muted = mutedOn(c.foregroundMuted, c.foreground, [canvas, card]);
  // One step off the canvas, for what hovers or is dropped on it: surface2 is the canvas itself in a light theme.
  const step = hoverStep(canvas, c.foreground, 0.07) ?? c.surface2;
  const q = p.query;
  const loading = q.isLoading;
  const pull = useUserRefresh(() => q.refetch());
  const scrollX = useAnimatedValue(0);
  // Compact shows one column; its cards come and go with presence, and picking another pill starts the list over.
  const sel = p.cols.find((col) => col.key === p.picked) ?? p.cols[0];
  const compactCards = usePresence(compact && sel && !loading ? sel.items : NO_CARDS as T[], keyOf, loading || !compact, `${compact}:${sel?.key ?? ""}`);
  // Cells that have a card travelling through them are raised, so the card is not painted under the columns it crosses.
  const [flying, setFlying] = useState<Record<string, number>>({});
  const fly = useCallback((cell: string, on: boolean) => setFlying((f) => ({ ...f, [cell]: Math.max(0, (f[cell] ?? 0) + (on ? 1 : -1)) })), []);
  // The wide board scrolls sideways to a column a Move-sheet move landed in, when that column is off screen.
  const { scrollTo: flowScroll, notify: flowNotify } = useFlowScroll(ui.reduceMotion);
  const wideRef = useRef<NativeScrollView>(null);
  const [wideView] = useState(() => ({ x: 0, width: 0 })); // a mutable record read in events and effects, never in render
  const trackX = useCallback((e: unknown) => {
    wideView.x = (e as { nativeEvent: { contentOffset: { x: number } } }).nativeEvent.contentOffset.x;
    flowNotify(wideView.x);
  }, [wideView, flowNotify]);
  const onWideScroll = useMemo(() => Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], { useNativeDriver: Platform.OS !== "web", listener: trackX }), [scrollX, trackX]);
  useEffect(() => {
    if (!p.reveal || compact) return;
    const i = p.cols.findIndex((col) => col.key === p.reveal!.col);
    if (i < 0) return;
    const left = i * (p.width + GAP), { x, width } = wideView;
    if (width > 0 && (left < x || left + p.width + 32 > x + width)) flowScroll(wideRef.current, Math.max(0, left), x);
  }, [p.reveal]); // eslint-disable-line react-hooks/exhaustive-deps -- only a new Move-sheet move scrolls
  const repoErrors = q.data?.errors ?? [];
  // Errors of a repository sit in its lane; any other (none expected) stays above the board.
  const stray = repoErrors.filter((e) => !repos.includes(e.repo));
  const top = q.error || stray.length ? (
    <View style={{ padding: compact ? space[3] : space[4], paddingBottom: 0, gap: space[2] }}>
      {q.error ? <LoadError what={noun} error={q.error} onRetry={() => void q.refetch()} /> : null}
      {stray.map((e) => <Banner key={e.repo} text={t("board.loadFailedFrom", { noun, repo: e.repo })} detail={e.message} onRetry={() => void q.refetch()} />)}
    </View>
  ) : null;
  if (!q.data && !loading) return top;
  if (p.empty && q.data && !q.error && !repoErrors.length && p.cols.every((col) => !col.items.length)) {
    return <View style={{ flex: 1, backgroundColor: canvas }}><ScrollView contentContainerStyle={{ padding: compact ? space[3] : space[4] }}>{p.empty}</ScrollView></View>;
  }
  const count = (col: Col<T>) => (loading ? "–" : String(col.items.length));
  const inLane = (col: Col<T>, repo: string) => col.items.filter((item) => item.repo === repo);
  const has = (col: Col<T>, repo: string) => col.has?.(repo) ?? true;
  const laneTotal = (repo: string) => p.cols.reduce((n, col) => n + inLane(col, repo).length, 0);
  const errorsOf = (repo: string) => repoErrors.filter((e) => e.repo === repo).map((e, i) => (
    <Banner key={i} text={t("board.loadFailedFrom", { noun, repo })} detail={e.message} onRetry={() => void q.refetch()} />
  ));

  if (compact) {
    type Row = { key: string; head?: string; entry?: Entry<T>; note?: string; errors?: ReactNode[] };
    const rows: Row[] = [];
    for (const repo of repos) {
      if (repos.length > 1) rows.push({ key: `h:${repo}`, head: repo });
      const errs = errorsOf(repo);
      if (errs.length) rows.push({ key: `e:${repo}`, errors: errs });
      if (loading) { rows.push({ key: `s:${repo}`, note: "" }); continue; }
      if (!sel) continue;
      const items = inLane(sel, repo);
      const shownHere = compactCards.shown.filter((e) => e.item.repo === repo);
      if (!has(sel, repo)) rows.push({ key: `n:${repo}`, note: t("board.notStateIn", { repo }) });
      else if (!items.length && !shownHere.length) rows.push({ key: `n:${repo}`, note: t("board.noneIn", { noun, title: sel.title }) });
      else for (const entry of shownHere) rows.push({ key: entry.key, entry });
    }
    const heads = rows.flatMap((r, i) => (r.head ? [i] : []));
    return (
      <View style={{ flex: 1, backgroundColor: canvas }}>
        {top}
        <Pills cols={p.cols} selected={sel?.key} count={count} onPick={p.onPick} />
        <CardScope card={card}>
        <FlatList
          style={{ flex: 1, backgroundColor: canvas }}
          data={rows}
          keyExtractor={(r) => r.key}
          stickyHeaderIndices={heads}
          renderItem={({ item: r, index }) => {
            if (r.head) {
              const repo = r.head;
              // The section header keeps the host's colors (the chip is not a card of this column).
              return (
                <UiContext.Provider value={ui}>
                <View accessibilityRole="header" style={{ minHeight: 44, paddingHorizontal: space[3], marginTop: index ? space[2] : 0, flexDirection: "row", alignItems: "center", gap: space[2], backgroundColor: canvas }}>
                  <Text numberOfLines={1} style={{ flex: 1, fontSize: type.body.fontSize, fontWeight: "600", color: c.foreground }}>{repo}</Text>
                </View>
                </UiContext.Provider>
              );
            }
            const body = r.entry ? <MotionCard entry={r.entry} wide={false} layout="" items={rows} gone={compactCards.gone} settled={compactCards.settled} onFly={NOOP} render={p.render} />
              : r.errors ? <View style={{ gap: space[2] }}>{r.errors}</View>
              : r.note === "" ? <View style={{ gap: space[2] }}><Skeleton /><Skeleton h={56} /></View>
              : <Text style={{ fontSize: type.body.fontSize, color: muted, paddingVertical: space[1] }}>{r.note}</Text>;
            return <View style={{ paddingHorizontal: space[3], paddingBottom: space[2] }}>{body}</View>;
          }}
          contentContainerStyle={{ paddingTop: heads.length ? 0 : space[3], paddingBottom: space[4] }}
          refreshControl={<RefreshControl refreshing={pull.refreshing} onRefresh={pull.start} tintColor={c.foregroundMuted} />}
        />
        </CardScope>
      </View>
    );
  }

  const gridWidth = p.cols.length * p.width + (p.cols.length - 1) * GAP;
  // The lane header follows the horizontal scroll, so it stays at the left edge (a sticky-left the host lacks).
  const pinned = { transform: [{ translateX: scrollX }] };
  const cell = (col: Col<T>, repo: string) => {
    if (!has(col, repo)) {
      return <Text style={{ width: p.width, fontSize: type.meta.fontSize, color: muted, paddingHorizontal: space[1], paddingVertical: space[2] + optical }}>{t("board.notStateHere")}</Text>;
    }
    const items = inLane(col, repo);
    const target = !!col.target?.(repo);
    const cellId = `${repo}\0${col.key}`;
    const content = (
      <CardScope card={card}>
        <View style={{ gap: space[2] }}>
          {loading ? <><Skeleton /><Skeleton h={56} /></> : null}
          <CardList items={items} loading={loading} wide render={p.render} target={target} accent={c.accent} muted={muted} onFly={(on) => fly(cellId, on)} />
        </View>
      </CardScope>
    );
    // The cell sits on the canvas, with no fill of its own: the highlight is a layer behind the cards that fades in on
    // `snap`. The bleed and the transparent border are always there, so highlighting never shifts the layout.
    const style: ViewStyle = { width: p.width + 8, margin: -space[1], padding: space[1] - HAIRLINE, borderRadius: radius.panel, borderWidth: 1, borderColor: "transparent", zIndex: flying[cellId] ? 20 : 0 };
    return (
      <View key={col.key} style={style}>
        <DropGlow on={target} fill={step} border={c.accent} />
        {col.zone ? col.zone(repo, content) : content}
      </View>
    );
  };
  return (
    <View style={{ flex: 1, backgroundColor: canvas }}>
      {top}
      <Animated.ScrollView ref={wideRef as never} horizontal style={{ flex: 1 }} scrollEventThrottle={16} contentContainerStyle={{ paddingHorizontal: space[4], alignItems: "stretch" }}
        onLayout={(e) => { wideView.width = e.nativeEvent.layout.width; }}
        onScroll={onWideScroll}>
        <ScrollView style={{ width: gridWidth }} stickyHeaderIndices={[0]} contentContainerStyle={{ paddingBottom: space[6] }}>
          <View style={{ flexDirection: "row", gap: GAP, paddingTop: space[3], paddingBottom: space[2], backgroundColor: canvas, borderBottomWidth: 1, borderColor: c.border }}>
            {p.cols.map((col) => (
              // The state label is the tooltip when the title is its plain name; the title is the header either way.
              <Press key={col.key} disabled dim={false} hover={false} title={col.name && col.name !== col.title ? col.name : undefined} accessible={false} style={{ width: p.width }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: space[1] }}>
                  {col.plain ? null : <StateMark shape={col.shape ?? "ring"} family={col.family} />}
                  <Text accessibilityRole="header" accessibilityLabel={col.name} numberOfLines={1} style={{ flexShrink: 1, fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{col.title}</Text>
                  <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: muted, fontVariant: TABULAR }}>{count(col)}</Text>
                </View>
              </Press>
            ))}
          </View>
          {repos.map((repo, i) => {
            const errs = errorsOf(repo);
            return (
              <View key={repo} style={{ paddingTop: space[4], marginTop: i ? space[2] : 0, borderTopWidth: i ? 1 : 0, borderColor: c.border, gap: space[2] }}>
                <Animated.View style={[{ height: 40, flexDirection: "row", alignItems: "center", gap: space[3], alignSelf: "flex-start" }, pinned]}>
                  <Press accessibilityRole="link" accessibilityLabel={t("board.openOnGithub", { repo })} onPress={() => open(`https://github.com/${repo}`)} hover={false}
                    style={(l) => ({ flexDirection: "row", alignItems: "center", gap: space[1], borderRadius: radius.control, backgroundColor: l.hovered || l.pressed ? step : "transparent" })}>
                    <Text accessibilityRole="header" numberOfLines={1} style={{ fontSize: type.title.fontSize, fontWeight: "600", color: c.foreground }}>{repo}</Text>
                    <Icon name="ExternalLink" size={12} color={c.foregroundMuted} />
                  </Press>
                  <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: muted, fontVariant: TABULAR }}>
                    {loading ? "–" : laneTotal(repo)} {t(`board.unit.${p.noun}`, { count: laneTotal(repo) })}
                  </Text>
                </Animated.View>
                {errs.length ? <Animated.View style={[{ gap: space[2], maxWidth: 720 }, pinned]}>{errs}</Animated.View> : null}
                <View style={{ flexDirection: "row", gap: GAP, alignItems: "flex-start", paddingHorizontal: space[1] }}>
                  {p.cols.map((col) => <View key={col.key} style={{ width: p.width, zIndex: flying[`${repo}\0${col.key}`] ? 20 : 0 }}>{cell(col, repo)}</View>)}
                </View>
              </View>
            );
          })}
        </ScrollView>
      </Animated.ScrollView>
    </View>
  );
}

function Pills<T>({ cols, selected, count, onPick }: { cols: Col<T>[]; selected?: string; count(c: Col<T>): string; onPick(k: string): void }) {
  const { c, base, reduceMotion } = useUi();
  const { card } = boardSurfaces(base); // an unselected pill is a card on the canvas, so it keeps a shape in a light theme
  const ref = useRef<NativeScrollView>(null);
  const xs = useRef<Record<string, number>>({});
  const at = useRef(0); // the row's scroll offset now
  const { scrollTo: flowScroll, notify: flowNotify } = useFlowScroll(reduceMotion);
  // The selected pill is brought into view on `flow`; the first layout and a layout shift place it at once.
  const reveal = (animated: boolean) => {
    const x = selected ? xs.current[selected] : undefined;
    if (x === undefined) return;
    if (animated) flowScroll(ref.current, Math.max(0, x - 12), at.current);
    else ref.current?.scrollTo({ x: Math.max(0, x - 12), animated: false });
  };
  useEffect(() => reveal(true), [selected]); // eslint-disable-line react-hooks/exhaustive-deps -- reveal only when the selection changes
  return (
    <View style={{ borderBottomWidth: 1, borderColor: c.border }}>
      <ScrollView ref={ref} horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ padding: space[3], gap: space[2] }}
        scrollEventThrottle={16} onScroll={(e) => { at.current = e.nativeEvent.contentOffset.x; flowNotify(at.current); }}>
        {cols.map((col) => {
          const on = col.key === selected;
          // The selected pill is inverted (neutral); every pill carries its state icon, the selected one in the inverted text color.
          const fg = on ? c.surface0 : c.foreground;
          return (
            <Press key={col.key} accessibilityRole="tab" aria-selected={on} onPress={() => onPick(col.key)} hitSlop={6}
              onLayout={(e) => { xs.current[col.key] = e.nativeEvent.layout.x; if (on) reveal(false); }}
              style={{
                height: 32, paddingHorizontal: space[3], borderRadius: radius.pill, flexDirection: "row", alignItems: "center", gap: space[1] + optical,
                backgroundColor: on ? c.foreground : card, borderWidth: 1, borderColor: on ? c.foreground : c.border,
              }}>
              {col.plain ? null : <StateMark shape={col.shape ?? "ring"} family={col.family} size={14} color={on ? c.surface0 : undefined} />}
              <Text style={{ fontSize: type.body.fontSize, fontWeight: on ? "600" : "500", color: fg }}>{col.title}</Text>
              <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: on ? c.surface0 : c.foregroundMuted, opacity: on ? 0.7 : 1, fontVariant: TABULAR }}>{count(col)}</Text>
            </Press>
          );
        })}
      </ScrollView>
    </View>
  );
}

/* ---------- State tones (client/tint.ts) ---------- */

// The tone of a family on the host theme; the same object per theme and family, so ToneScope's context stays stable.
export function useTone(): (f: Family | null) => Tone | null {
  const { base } = useUi();
  return (f) => cachedTone(base, f);
}

// Draws its children in a column's tone: cards, pills, hovers and muted text inside take the state's colors.
export function ToneScope({ t, children }: { t: Tone | null; children: ReactNode }) {
  const ui = useUi();
  const value = useMemo(
    () => (t ? { ...ui, c: {
        ...ui.base, surface1: t.card, surface2: t.chip, border: t.border, foregroundMuted: t.muted,
        statusSuccess: t.success, statusWarning: t.warning, statusDanger: t.danger,
      } } : ui),
    [ui, t],
  );
  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

// The cards of a board sit one step above its canvas (client/tokens.ts boardSurfaces): a light theme draws them on surface0.
function CardScope({ card, children }: { card: string; children: ReactNode }) {
  const ui = useUi();
  const value = useMemo(() => (ui.base.surface1 === card ? ui : { ...ui, c: { ...ui.base, surface1: card } }), [ui, card]);
  return <UiContext.Provider value={value}>{children}</UiContext.Provider>;
}

/* ---------- Small components ---------- */

export function TitleLink({ title, url, label }: { title: string; url: string; label: string }) {
  const { c } = useUi();
  return (
    <Press accessibilityRole="link" accessibilityLabel={label} onPress={() => open(url)} hover={false}>
      <Text numberOfLines={3} style={{ fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, lineHeight: type.title.lineHeight, color: c.foreground }}>{title}</Text>
    </Press>
  );
}

// What a card's work is at: the kit chip, so it reads before the muted text beside it.
export function ManualBadge() {
  const { c } = useUi();
  const t = useT();
  const tone = useTone()(MANUAL_FAMILY);
  return (
    <View accessible accessibilityLabel={t("board.manual.a11y")}
      style={{ height: 20, flexDirection: "row", alignItems: "center", gap: space[1], borderWidth: 1, borderColor: tone?.border ?? c.border, backgroundColor: tone?.chip ?? c.surface2, borderRadius: radius.pill, paddingHorizontal: space[2] }}>
      <Icon name="Hand" size={11} color={tone?.dot ?? c.foreground} />
      <Text style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: tone?.muted ?? c.foreground }}>{t("board.manual.label")}</Text>
    </View>
  );
}

// A card's lane names its repository; with several, screen readers still hear owner/name with the number.
export const refOf = (x: { repo: string; number: number }, multi: boolean) => (multi ? `${x.repo}#${x.number}` : `#${x.number}`);

// The cards of one wide cell, with presence (a card a refresh removes stays until its exit ends), and the drop slot above
// them. The slot's own mount state lives here, so the cards render again, and measure their new place, when it opens or closes.
function CardList<T extends { repo: string; number: number }>(p: {
  items: T[]; loading: boolean; wide: boolean; render(t: T): ReactNode; target: boolean; accent: string; muted: string; onFly(on: boolean): void;
}) {
  const { reduceMotion } = useUi();
  const { shown, gone, settled } = usePresence(p.loading ? NO_CARDS as T[] : p.items, keyOf, p.loading);
  // The drop slot opens on `glide`; the empty column's own slot shows when no drop is offered.
  const slot = useEnter(p.target, { feel: "glide", reduceMotion });
  const empty = !p.loading && !p.items.length;
  // The cards may change places when the slot opens or closes, the column width changes, or a card comes, goes or starts to leave.
  const layout = `${slot.mounted ? 1 : 0}|${p.wide ? 1 : 0}|${shown.map((e) => `${e.key}${e.leaving ? "-" : ""}`).join("\0")}`;
  return (
    <>
      {slot.mounted ? <Animated.View style={slot.style}><Slot color={p.accent} height={40} /></Animated.View> : empty ? <Slot color={p.muted} height={40} /> : null}
      {shown.map((e) => <MotionCard key={e.key} entry={e} wide={p.wide} layout={layout} items={p.items} gone={gone} settled={settled} onFly={p.onFly} render={p.render} />)}
    </>
  );
}
const NOOP = () => {};
const NO_CARDS: { repo: string; number: number }[] = [];

// One card of a board, with its enter, exit and slide (useCardMotion). A leaving card takes no input.
function MotionCard<T extends { repo: string; number: number }>(p: { entry: Entry<T>; wide: boolean; layout: string; items: unknown; gone(key: string): void; settled(key: string): void; onFly(on: boolean): void; render(t: T): ReactNode }) {
  const { reduceMotion } = useUi();
  const { entry: e } = p;
  const { bind, onLayout, style } = useCardMotion({ id: e.key, leaving: e.leaving, fresh: e.fresh, order: e.order, wide: p.wide, layout: p.layout, items: p.items, render: p.render, reduceMotion, onGone: () => p.gone(e.key), onSettled: () => p.settled(e.key), onFly: p.onFly });
  return (
    <Animated.View ref={bind as never} onLayout={onLayout} style={style} pointerEvents={e.leaving ? "none" : "auto"}>
      {p.render(e.item)}
    </Animated.View>
  );
}
