// For you › In flight (docs/design.md 2.3): every PR that moves toward merge and does not need the maintainer, as one
// group in the server's order (shared/for-you.mjs). Each row has two lines: `#n title` on line 1, and the stage chip,
// the queue position on a `next` row and the merge facts on line 2. A press opens the live agent, else the review
// sheet, else the PR on GitHub.
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Animated, Text, View } from "react-native";
import type { Pr } from "../shared/contracts";
import { useLiveAgentId } from "./Agents";
import { inFlightFacts, inFlightFullText, type InFlightFact, type InFlightFactClass, type InFlightItem, type InFlightStage } from "./in-flight";
import { open as openUrl, Press, TABULAR, useUi } from "./kit";
import { reduced, springTo, useAnimatedValue, useEnter } from "./motion";
import { getLanguage, useT, type MessageKey, type Translate } from "./i18n";
import { Group, Title } from "./panel-kit";
import { edgeOn } from "./tint";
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
            {items.map((x, i) => (
              "issue" in x.row
                ? <IssueRow key={`${x.repo.toLowerCase()}#i${x.row.issue}`} repo={x.repo} row={x.row} first={i === 0} openAgent={openAgent} />
                : <InFlightRowView key={`${x.repo.toLowerCase()}#${x.row.pr}`} repo={x.repo} row={x.row} first={i === 0} now={now} pr={prOf(x.repo, x.row.pr)} onOpenReview={onOpenReview} openAgent={openAgent} />
            ))}
          </Group>
        </Animated.View>
      ) : null}
    </View>
  );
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

function InFlightRowView({ repo, row, first, now, pr, onOpenReview, openAgent }: {
  repo: string; row: import("../shared/panel").InFlightRow; first: boolean; now: number; pr: Pr | undefined; onOpenReview(pr: Pr): void; openAgent?: (agentId: string) => void;
}) {
  const t = useT();
  const timeZone = useBoardTimeZone();
  const liveAgentId = useLiveAgentId({ repo, number: row.pr, issues: row.issues, agents: pr?.agents ?? [] });
  const facts = inFlightFacts({ stage: row.stage, merge: row.merge, now, t, wait: row.wait, timeZone, locale: getLanguage() });
  const full = inFlightFullText(row.stage, row.merge, now, t, row.wait);
  const position = row.stage === "next" ? row.merge?.position ?? null : null;
  const title = row.title ?? pr?.title ?? "";
  const target = pressTarget({ repo, n: row.pr, title, liveAgentId, openAgent, pr, onOpenReview }, t);
  return <Row first={first} n={row.pr} title={title} stage={row.stage} target={target} position={position} facts={facts} full={full} />;
}

const TAG_FACTS: ReadonlySet<InFlightFactClass> = new Set(["step", "retry", "waitKind", "queuePosition", "reviewers", "inbox", "capacity", "quota", "paused", "probe"]);
function Row({ first, n, title, stage, target, position, facts = [], full = [] }: {
  first: boolean; n: number; title: string | null; stage: InFlightStage | "planning";
  target: { label: string; go: () => void }; position?: number | null; facts?: InFlightFact[]; full?: string[];
}) {
  const { c } = useUi();
  const t = useT();
  const tags = facts.filter((f) => TAG_FACTS.has(f.class));
  const fields = facts.filter((f) => f.class === "reason" || f.class === "clears" || f.class === "attempt" || f.class === "queuePause");
  const legacy = facts.filter((f) => f.class === "legacy");
  const fullText = full.length ? full : facts.map((f) => f.detail ?? f.label);
  const label = [target.label, t(IN_FLIGHT_STAGE[stage].word), position ? t("inFlight.row.position", { n: position }) : null, ...fullText].filter(Boolean).join(", ");
  const small = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight } as const;
  return (
    <Press accessibilityRole="button" accessibilityLabel={label} onPress={target.go}
      style={{ minHeight: 44, paddingHorizontal: space[4], paddingVertical: space[2], borderTopWidth: first ? 0 : 1, borderColor: c.border, gap: space[1] }}>
      <Text numberOfLines={1} style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>
        <Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>#{n}</Text>{title ? ` ${title}` : ""}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space[2], minWidth: 0 }}>
        <StageChip stage={stage} />
        {position ? <Position n={position} /> : null}
        {tags.map((f) => <FactTag key={`${f.class}:${f.label}`} text={f.label} />)}
        {fields.length ? <Text style={{ ...small, flexShrink: 1, minWidth: 0, color: c.foregroundMuted, fontVariant: TABULAR }}>{fields.map((f) => f.label).join(" · ")}</Text> : null}
        {legacy.length ? <Text style={{ ...small, flexShrink: 1, minWidth: 0, color: c.foregroundMuted, fontVariant: TABULAR }}>{legacy.map((f) => f.label).join(" · ")}</Text> : null}
      </View>
    </Press>
  );
}

// One fact tag: the same quiet outline as the queue position, so tags read as facts and the stage chip keeps the tone.
// A long tag never overflows the row: the tag keeps the row width and its text truncates with an ellipsis. The full
// text stays in the accessible label of the row.
function FactTag({ text }: { text: string }) {
  const { c } = useUi();
  const edge = edgeOn(c.border, c.foregroundMuted, [c.surface1]);
  return (
    <View style={{ flexShrink: 0, maxWidth: "100%", flexDirection: "row", alignItems: "center", height: 24, paddingHorizontal: space[2], borderRadius: radius.control - space[1], borderWidth: 1, borderColor: edge }}>
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted, fontVariant: TABULAR }}>{text}</Text>
    </View>
  );
}

// The stage chip: the stage word and icon in the stage tone on a thin outline.
function StageChip({ stage }: { stage: InFlightStage | "planning" }) {
  const { c } = useUi();
  const t = useT();
  const look = IN_FLIGHT_STAGE[stage];
  const color = c[look.tone];
  return (
    <View style={{ flexShrink: 0, flexDirection: "row", alignItems: "center", gap: space[1], height: 24, paddingHorizontal: space[2], borderRadius: radius.control - space[1], borderWidth: 1, borderColor: color }}>
      <Icon name={look.icon} size={12} color={color} />
      <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "600", color }}>{t(look.word)}</Text>
    </View>
  );
}

// The queue position as a small outlined box with a bare tabular number, so it is not mistaken for the PR number.
function Position({ n }: { n: number }) {
  const { c } = useUi();
  // The theme's border is near the card color in dark mode: move it until it reads at 3:1 on the row.
  const edge = edgeOn(c.border, c.foregroundMuted, [c.surface1]);
  return (
    <View style={{ flexShrink: 0, minWidth: 24, alignItems: "center", paddingHorizontal: space[1], borderRadius: radius.control, borderWidth: 1, borderColor: edge }}>
      <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foregroundMuted, fontVariant: TABULAR }}>{n}</Text>
    </View>
  );
}
