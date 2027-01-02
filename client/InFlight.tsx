// For you › In flight (docs/design.md 2.3): every PR that moves toward merge and does not need the maintainer, as one
// group in the server's order (shared/for-you.mjs). Each row has two lines: `#n title` on line 1, and one line of tags
// on line 2 (the stage chip with its primary term, then the secondary tags and a `+N` count). A press opens the live
// agent, else the review sheet, else the PR on GitHub. The expand control beside it shows the details of the row.
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Animated, Text, View, type LayoutChangeEvent } from "react-native";
import type { Pr } from "../shared/contracts";
import { useLiveAgentId } from "./Agents";
import { stampLabel, stampOf, type Stamp } from "./approved-stamp";
import { StampLayer } from "./ApprovedStamp";
import { useMe } from "./Apm";
import { fitTags, hasDot, inFlightDetails, inFlightFacts, inFlightFullText, inFlightHasMore, inFlightTags, isReportable, type InFlightFact, type InFlightGroup, type InFlightItem, type InFlightStage } from "./in-flight";
import { open as openUrl, Press, TABULAR, useUi } from "./kit";
import { reduced, springTo, useAnimatedValue, useEnter } from "./motion";
import { getLanguage, useT, type MessageKey, type Translate } from "./i18n";
import { Group, Title } from "./panel-kit";
import { radius, space, type } from "./tokens";
import { useBoardTimeZone } from "./language";
import { useNow } from "./useNow";

type Tone = "statusSuccess" | "statusWarning" | "statusDanger" | "foregroundMuted";
// The chip of each stage: its word, a Lucide icon and a tone. The merge-queue stages keep the old Merge queue panel's
// icons and tones. Work by an agent is muted, a hold or rework is warning, and a failure or block is danger.
const IN_FLIGHT_STAGE: Record<InFlightStage | "planning", { word: MessageKey; icon: string; tone: Tone }> = {
  planning: { word: "inFlight.stage.planning", icon: "ListChecks", tone: "foregroundMuted" },
  merging: { word: "inFlight.stage.merging", icon: "GitMerge", tone: "statusSuccess" },
  syncing: { word: "inFlight.stage.syncing", icon: "RefreshCw", tone: "statusSuccess" },
  next: { word: "inFlight.stage.next", icon: "ArrowRight", tone: "statusSuccess" },
  "backing-off": { word: "inFlight.stage.backingOff", icon: "RotateCw", tone: "statusWarning" },
  held: { word: "inFlight.stage.held", icon: "CirclePause", tone: "statusWarning" },
  approved: { word: "inFlight.stage.approved", icon: "Check", tone: "statusSuccess" },
  verifying: { word: "inFlight.stage.verifying", icon: "ShieldEllipsis", tone: "foregroundMuted" },
  "pending-ci": { word: "inFlight.stage.pendingCi", icon: "Hourglass", tone: "foregroundMuted" },
  queued: { word: "inFlight.stage.queued", icon: "Clock", tone: "foregroundMuted" },
  reviewing: { word: "inFlight.stage.reviewing", icon: "Eye", tone: "foregroundMuted" },
  coding: { word: "inFlight.stage.coding", icon: "Code", tone: "foregroundMuted" },
  conflict: { word: "inFlight.stage.conflict", icon: "TriangleAlert", tone: "statusWarning" },
  "ci-failed": { word: "inFlight.stage.ciFailed", icon: "CircleX", tone: "statusDanger" },
  "verify-failed": { word: "inFlight.stage.verifyFailed", icon: "ShieldX", tone: "statusDanger" },
  "changes-requested": { word: "inFlight.stage.changesRequested", icon: "MessageSquare", tone: "statusWarning" },
  designing: { word: "inFlight.stage.designing", icon: "PenTool", tone: "foregroundMuted" },
  blocked: { word: "inFlight.stage.blocked", icon: "OctagonAlert", tone: "statusDanger" },
};

// The group: a heading with the count, and a chevron button on the right that folds the rows on `glide`; left out when empty.
export function InFlight({ items, prOf, onOpenReview, openAgent }: {
  items: InFlightItem[]; prOf(repo: string, n: number): Pr | undefined; onOpenReview(pr: Pr): void; openAgent?: (agentId: string) => void;
}) {
  const { c, reduceMotion } = useUi();
  const t = useT();
  const [shown, setShown] = useState(true);
  const enter = useEnter(shown, { reduceMotion });
  const turn = useAnimatedValue(shown ? 1 : 0);
  useEffect(() => {
    if (reduced("translate", reduceMotion)) turn.setValue(shown ? 1 : 0);
    else springTo(turn, shown ? 1 : 0, "snap");
  }, [shown, reduceMotion, turn]);
  const now = useNow(30_000);
  const [openRows, toggle] = useOpenRows(items.flatMap((x) => ("issue" in x.row ? [] : [`${x.repo.toLowerCase()}#${x.row.pr}`])));
  if (!items.length) return null;
  return (
    <View style={{ gap: space[2], marginTop: space[3] }}>
      {/* The title stays a heading outside the button, so a screen reader can jump to it; the chevron is the toggle. */}
      <Title text={t("inFlight.title")} count={items.length} right={(
        <Press accessibilityRole="button" aria-expanded={shown} accessibilityState={{ expanded: shown }} accessibilityLabel={shown ? t("inFlight.collapse") : t("inFlight.expand")}
          onPress={() => setShown(!shown)} style={{ width: 44, height: 44, borderRadius: radius.control, alignItems: "center", justifyContent: "center" }}>
          <Animated.View style={{ transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["-90deg", "0deg"] }) }] }}>
            <Icon name="ChevronDown" size={16} color={c.foregroundMuted} />
          </Animated.View>
        </Press>
      )} />
      {enter.mounted ? (
        <Animated.View style={enter.style}>
          <Group>
            {items.map((x, i) => {
              if ("issue" in x.row) return <IssueRow key={`${x.repo.toLowerCase()}#i${x.row.issue}`} repo={x.repo} row={x.row} first={i === 0} openAgent={openAgent} />;
              const key = `${x.repo.toLowerCase()}#${x.row.pr}`;
              return <InFlightRowView key={key} repo={x.repo} row={x.row} first={i === 0} now={now} pr={prOf(x.repo, x.row.pr)} onOpenReview={onOpenReview} openAgent={openAgent}
                open={openRows.has(key)} onToggle={() => toggle(key)} />;
            })}
          </Group>
        </Animated.View>
      ) : null}
    </View>
  );
}

// The open rows, by row key, while the view is mounted. Each row starts closed. A model push keeps the state, and a row
// that leaves the list forgets it (adjusted during render, so no effect sets state).
function useOpenRows(keys: string[]): [ReadonlySet<string>, (key: string) => void] {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const live = new Set(keys);
  if ([...open].some((k) => !live.has(k))) setOpen(new Set([...open].filter((k) => live.has(k))));
  const toggle = (key: string) => setOpen((old) => {
    const next = new Set(old);
    if (!next.delete(key)) next.add(key);
    return next;
  });
  return [open, toggle];
}

// The press target: the agent that works on the PR now, else the review sheet, else GitHub when the list lacks the PR.
function pressTarget(p: { repo: string; n: number; title: string; liveAgentId: string | null; openAgent?: (agentId: string) => void; pr: Pr | undefined; onOpenReview(pr: Pr): void }, t: Translate) {
  const { liveAgentId, openAgent, pr } = p;
  const values = { pr: p.n, title: p.title ? ` ${p.title}` : "" };
  if (liveAgentId && openAgent) return { label: t("inFlight.row.openAgent", values), go: () => openAgent(liveAgentId) };
  if (pr) return { label: t("inFlight.row.openReview", values), go: () => p.onOpenReview(pr) };
  return { label: t("inFlight.row.openGithub", values), go: () => openUrl(`https://github.com/${p.repo}/pull/${p.n}`) };
}

function IssueRow({ repo, row, first, openAgent }: {
  repo: string; row: import("../shared/panel").InFlightIssueRow; first: boolean; openAgent?: (agentId: string) => void;
}) {
  const t = useT();
  const { issue, agentId, stage, title } = row;
  const values = { issue, title: title ? ` ${title}` : "" };
  const target = agentId && openAgent
    ? { label: t("inFlight.row.issueAgent", values), go: () => openAgent(agentId) }
    : { label: t("inFlight.row.issueGithub", values), go: () => openUrl(`https://github.com/${repo}/issues/${issue}`) };
  return <Row first={first} n={issue} title={title} stage={stage} target={target} />;
}

function InFlightRowView({ repo, row, first, now, pr, onOpenReview, openAgent, open, onToggle }: {
  repo: string; row: import("../shared/panel").InFlightRow; first: boolean; now: number; pr: Pr | undefined; onOpenReview(pr: Pr): void; openAgent?: (agentId: string) => void;
  open: boolean; onToggle(): void;
}) {
  const t = useT();
  const timeZone = useBoardTimeZone();
  const liveAgentId = useLiveAgentId({ repo, number: row.pr, issues: row.issues, agents: pr?.agents ?? [] });
  const facts = inFlightFacts({ stage: row.stage, merge: row.merge, now, t, wait: row.wait, timeZone, locale: getLanguage() });
  const full = inFlightFullText(row.stage, row.merge, now, t, row.wait);
  const position = row.stage === "next" ? row.merge?.position ?? null : null;
  const title = row.title ?? pr?.title ?? "";
  const target = pressTarget({ repo, n: row.pr, title, liveAgentId, openAgent, pr, onOpenReview }, t);
  const detailsId = `in-flight-details-${repo.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${row.pr}`;
  // The stamp follows the server's head-matched fact. A just-sent Approve (a stand-in row with no fact, client/in-flight.ts) takes
  // the signed-in login until the server catches up.
  const me = useMe(repo);
  const stamp = stampOf({ approval: row.approval, mine: row.stage === "approved" && pr?.approved, me });
  return <Row first={first} n={row.pr} title={title} stage={row.stage} target={target} position={position} facts={facts} code={row.merge?.code ?? null} full={full} open={open} onToggle={onToggle} detailsId={detailsId} stamp={stamp} />;
}

const TERM_FLOOR = 48; // px of the primary term that stay when the chip truncates
type Widths = { chip: number; term: number; tags: number[]; more: number };
const NO_WIDTHS: Widths = { chip: 0, term: 0, tags: [], more: 0 };
// One row (docs/design.md 2.3): a horizontal container with the press target and, when the row has facts, the expand
// control in a 44 px column at the right. The press target holds the title line and the one-line tag line. The control
// is a sibling, so the two targets touch and never overlap. The details of an open row follow the container, outside
// the press target: a screen reader reaches them after the control, and a tap on them opens nothing.
function Row({ first, n, title, stage, target, position, facts = [], code, full = [], open = false, onToggle, detailsId, stamp = null }: {
  first: boolean; n: number; title: string | null; stage: InFlightStage | "planning";
  target: { label: string; go: () => void }; position?: number | null; facts?: InFlightFact[]; code?: string | null; full?: string[];
  open?: boolean; onToggle?: () => void; detailsId?: string; stamp?: Stamp | null;
}) {
  const { c, reduceMotion } = useUi();
  const t = useT();
  const { primary, secondary } = stage === "planning" ? { primary: null, secondary: [] } : inFlightTags(stage, facts, code);
  const fullText = full.length ? full : facts.map((f) => f.detail ?? f.label);
  // The row's label says who approved; the stamp itself is hidden from screen readers.
  const label = [target.label, t(IN_FLIGHT_STAGE[stage].word), stamp ? stampLabel(stamp, t) : null, position ? t("inFlight.row.position", { n: position }) : null, ...fullText].filter(Boolean).join(", ");
  const [hidden, setHidden] = useState(0);
  // The control shows only when the details add text (`inFlightHasMore`). `hidden` comes from the closed fit of the tag
  // line at its real width: with the control the line is 44 px narrower, so a row that hides facts keeps its control.
  const hasControl = Boolean(onToggle) && inFlightHasMore(facts, hidden);
  return (
    <View style={{ borderTopWidth: first ? 0 : 1, borderColor: c.border, position: "relative", overflow: "hidden" }}>
      {stamp ? <StampLayer stamp={stamp} label="" /> : null}
      <View style={{ flexDirection: "row" }}>
        <Press accessibilityRole="button" accessibilityLabel={label} onPress={target.go}
          style={{ flex: 1, minWidth: 0, minHeight: 44, paddingLeft: space[4], paddingRight: hasControl ? 0 : space[4], paddingVertical: space[2], gap: space[1] }}>
          <Text numberOfLines={1} style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>
            <Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>#{n}</Text>{title ? ` ${title}` : ""}
          </Text>
          <TagLine stage={stage} primary={primary} secondary={secondary} open={open} onHidden={setHidden} />
        </Press>
        {hasControl ? <ExpandControl open={open} label={t("inFlight.row.details", { pr: n })} controls={open ? detailsId : undefined} onPress={onToggle!} /> : null}
      </View>
      {hasControl ? <DetailLines id={detailsId} facts={facts} open={open} reduceMotion={reduceMotion} /> : null}
    </View>
  );
}

// Line 2: the stage chip with its primary term, the secondary tags that fit and the `+N` count; an open row wraps and
// shows every tag. The widths come from hidden copies inside the line (the chip, every secondary tag and a `+9` count
// tag, on one line without wrap). The copies never change with the visible layout, so no measure loop can occur. Their
// key holds the terms and the language, so they mount and measure again only when one of those changes. Until they are
// measured, the line shows every tag and clips the rest.
function TagLine({ stage, primary, secondary, open, onHidden }: {
  stage: InFlightStage | "planning"; primary: InFlightFact | null; secondary: InFlightFact[]; open: boolean; onHidden?: (hidden: number) => void;
}) {
  const t = useT();
  const measureKey = [getLanguage(), stage, primary?.term ?? "", ...secondary.map((f) => f.term ?? "")].join("\n");
  const [stored, setStored] = useState<Widths & { key: string }>({ ...NO_WIDTHS, key: "" });
  const [line, setLine] = useState(0);
  const widths: Widths = stored.key === measureKey ? stored : NO_WIDTHS;
  const measure = (k: "chip" | "term" | "more" | number) => (e: LayoutChangeEvent) => {
    const w = Math.ceil(e.nativeEvent.layout.width);
    setStored((prev) => withWidth(prev.key === measureKey ? prev : { ...NO_WIDTHS, key: measureKey }, k, w));
  };
  const measured = widths.chip > 0 && widths.more > 0 && secondary.every((_, i) => (widths.tags[i] ?? 0) > 0);
  const closed = measured
    ? fitTags({ line, chip: widths.chip, floor: widths.chip - Math.max(0, widths.term - TERM_FLOOR), tags: widths.tags.slice(0, secondary.length), more: widths.more, gap: space[1] })
    : { shown: secondary.length, chip: widths.chip };
  const fit = open ? { shown: secondary.length, chip: widths.chip } : closed;
  const hidden = secondary.length - fit.shown;
  // The closed fit drives the expand control (`inFlightHasMore`), so an open row keeps its control.
  const closedHidden = secondary.length - closed.shown;
  // Only a measured fit counts. While the copies measure again (a term or the language changed), Row keeps the last
  // count, so the control and the open details do not unmount for those frames. No facts: the count is 0 at once.
  const reportable = isReportable(secondary.length, measured, line);
  useEffect(() => { if (reportable) onHidden?.(closedHidden); }, [reportable, closedHidden, onHidden]);
  const lead = Boolean(primary?.term) || fit.shown > 0;
  return (
    <View onLayout={(e) => setLine(Math.floor(e.nativeEvent.layout.width))}
      style={{ flexDirection: "row", alignItems: "center", flexWrap: open ? "wrap" : "nowrap", overflow: "hidden", gap: space[1], minWidth: 0, minHeight: 24 }}>
      <ChipUnit stage={stage} term={primary?.term ?? null} maxWidth={hidden && fit.chip > 0 ? fit.chip : undefined} />
      {secondary.slice(0, fit.shown).map((f, i) => <MetaText key={`${f.class}:${f.label}`} text={f.term ?? ""} dot={hasDot(i, Boolean(primary?.term))} />)}
      {hidden ? <MetaText text={t("inFlight.more", { n: hidden })} dot={lead} /> : null}
      {secondary.length ? (
        <View key={measureKey} aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants" pointerEvents="none"
          style={{ position: "absolute", left: 0, top: 0, opacity: 0, flexDirection: "row", gap: space[1] }}>
          <ChipUnit stage={stage} term={primary?.term ?? null} onLayout={measure("chip")} onTermLayout={measure("term")} />
          {secondary.map((f, i) => <MetaText key={`${f.class}:${f.label}`} text={f.term ?? ""} dot={hasDot(i, Boolean(primary?.term))} onLayout={measure(i)} />)}
          <MetaText text={t("inFlight.more", { n: 9 })} dot onLayout={measure("more")} />
        </View>
      ) : null}
    </View>
  );
}
const withWidth = (old: Widths & { key: string }, k: "chip" | "term" | "more" | number, w: number): Widths & { key: string } => {
  if (typeof k !== "number") return old[k] === w ? old : { ...old, [k]: w };
  if (old.tags[k] === w) return old;
  const tags = [...old.tags];
  tags[k] = w;
  return { ...old, tags };
};

// `In flight row › Show or hide details`: a 44 px column beside the two lines, with a chevron that turns on `snap` (at
// once with reduced motion). The label stays the same. `aria-expanded` carries the state, and `aria-controls` names the
// open details (react-native-web reads it, its types do not list it).
function ExpandControl({ open, label, controls, onPress }: { open: boolean; label: string; controls?: string; onPress: () => void }) {
  const { c, reduceMotion } = useUi();
  const turn = useAnimatedValue(open ? 1 : 0);
  useEffect(() => {
    if (reduced("translate", reduceMotion)) turn.setValue(open ? 1 : 0);
    else springTo(turn, open ? 1 : 0, "snap");
  }, [open, reduceMotion, turn]);
  const controlled: Record<string, string> = controls ? { "aria-controls": controls } : {};
  return (
    <Press accessibilityRole="button" aria-expanded={open} accessibilityState={{ expanded: open }} accessibilityLabel={label} onPress={onPress} {...controlled}
      style={{ width: 44, minHeight: 44, alignSelf: "stretch", alignItems: "center", justifyContent: "center" }}>
      <Animated.View style={{ transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "180deg"] }) }] }}>
        <Icon name="ChevronDown" size={16} color={c.foregroundMuted} />
      </Animated.View>
    </Press>
  );
}

const GROUP_LABEL: Record<InFlightGroup, MessageKey> = {
  blocker: "inFlight.group.blocker", merge: "inFlight.group.merge", review: "inFlight.group.review", agent: "inFlight.group.agent", limits: "inFlight.group.limits",
};
// The details of an open row, under the press target and the control: one line for each group, the label in a 56 px
// column and the full texts beside it. They enter on `glide` with a 4 px move down and leave on the exit curve; reduced
// motion keeps the fade only. `nativeID` gives the element id that the control's `aria-controls` names.
function DetailLines({ id, facts, open, reduceMotion }: { id?: string; facts: InFlightFact[]; open: boolean; reduceMotion: boolean }) {
  const { c } = useUi();
  const t = useT();
  const enter = useEnter(open, { distance: -4, reduceMotion });
  if (!enter.mounted) return null;
  const small = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontVariant: TABULAR } as const;
  return (
    <Animated.View nativeID={id} style={[{ gap: space[1], paddingHorizontal: space[4], paddingBottom: space[2] }, enter.style]}>
      {inFlightDetails(facts).map((d) => (
        <View key={d.group} style={{ flexDirection: "row", gap: space[2] }}>
          <Text style={{ ...small, width: 56, fontWeight: "600", color: c.foregroundMuted }}>{t(GROUP_LABEL[d.group])}</Text>
          <View style={{ flex: 1, minWidth: 0 }}>
            {d.text ? <Text style={{ ...small, color: c.foreground }}>{d.text}</Text> : null}
            {d.clears ? <Text style={{ ...small, color: c.foregroundMuted }}>{d.clears}</Text> : null}
          </View>
        </View>
      ))}
    </Animated.View>
  );
}

// One secondary fact as plain meta text: 12/500 muted, no border, no tone and no icon. `dot` puts the ` · ` joiner before it.
function MetaText({ text, dot, onLayout }: { text: string; dot: boolean; onLayout?: (e: LayoutChangeEvent) => void }) {
  const { c } = useUi();
  return (
    <Text onLayout={onLayout} numberOfLines={1} style={{ flexShrink: 0, fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{dot ? "· " : ""}{text}</Text>
  );
}

// The stage chip and the primary term as one unit. The chip keeps its width; the term is plain meta text at 12/600 in
// `foreground` and truncates first when the line is narrow.
function ChipUnit({ stage, term = null, maxWidth, onLayout, onTermLayout }: {
  stage: InFlightStage | "planning"; term?: string | null; maxWidth?: number;
  onLayout?: (e: LayoutChangeEvent) => void; onTermLayout?: (e: LayoutChangeEvent) => void;
}) {
  const { c } = useUi();
  return (
    <View onLayout={onLayout} style={{ flexShrink: maxWidth ? 1 : 0, maxWidth, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space[1] }}>
      <StageChip stage={stage} />
      {term ? <Text onLayout={onTermLayout} numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontSize: type.meta.fontSize, fontWeight: "600", color: c.foreground, fontVariant: TABULAR }}>{term}</Text> : null}
    </View>
  );
}

// The stage chip: the stage word and icon in the stage tone on a thin outline. It is the only bordered element of the line.
function StageChip({ stage }: { stage: InFlightStage | "planning" }) {
  const { c } = useUi();
  const t = useT();
  const look = IN_FLIGHT_STAGE[stage];
  const color = c[look.tone];
  return (
    <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space[1], height: 24, paddingHorizontal: space[2], borderRadius: radius.control - space[1], borderWidth: 1, borderColor: color }}>
      <Icon name={look.icon} size={12} color={color} />
      <Text numberOfLines={1} style={{ flexShrink: 0, fontSize: type.meta.fontSize, fontWeight: "600", color }}>{t(look.word)}</Text>
    </View>
  );
}
