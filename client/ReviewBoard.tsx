import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useConfirm } from "./useConfirm";
import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Animated, RefreshControl, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { acceptDesign, approvePr, requestChangesPr, keyOf, prSummary, selfApprovePr, STALE_DESIGN, STALE_HEAD, toggleManual, type Pr } from "../shared/contracts";
import { sameName } from "../shared/helpers.mjs";
import { APPLIED_TTL_MS, applied, prActKey, type PrAct } from "./applied";
import { clearActErrors, isStale, usePrAct } from "./usePrAct";
import { reduced, springTo, useAnimatedValue, useEnter } from "./motion";
import { Banner, Btn, Chip, InlineError, LoadError, MONO, MoreLink, msg, open, Sheet, TABULAR, useUi, Press, Skeleton, Empty } from "./kit";
import { Meta } from "./Marks";
import { NeedsYou } from "./NeedsYou";
import { usePrWaiting, WaitingChip } from "./WaitingChip";
import { ForYouContext, RepoEnginesContext, type ForYouShown } from "./RepoEngines";
import { AgentRow, AgentsProvider, useLiveAgentId } from "./Agents";
import { useHandBack } from "./HandBack";
import { SUMMARY_STALE_MS, useUserRefresh } from "./refresh";
import { PrAgents, usePrAgents } from "./Stats";
import { age, approvalConfirmation, approvalTransitionStatus, canRetryAct, neededPreview, reviewSections, reviewsWhileVerifying, stageOf, type PanelQueuesRef, type QueueRef } from "./format";
import { ChecksChip, VerdictChip, verdictShown } from "./ReviewChips";
import { MERGE_QUEUE_KEY, MergeQueuePanel, useMergeQueue } from "./MergeQueuePanel";
import { ProvidersPanel } from "./ProvidersPanel";
import { refreshSupervisorDay, SUPERVISOR_DAY_KEY, SupervisorDay } from "./SupervisorDay";
import { progressDetail, progressParts } from "../shared/progress";
import { stateFamily } from "./tint";
import { optical, radius, space, type } from "./tokens";
import { usePrs, FocusPrContext, ReposContext, OpenNeedsContext, HighlightContext } from "./board-context";
import { NO_PRS, NO_SUPERVISORS, Multiline } from "./TaskBoard";
import { PREVIEW_MAX_AGE_MS, prsView, type PreviewRead } from "./repo-scope";
import { listHeld } from "./login";
import { useTone, ToneScope, refOf, ManualBadge } from "./Board";

/* ---------- For you: a list in sections, one row per PR, and a review sheet (docs/design.md 2.3, server/logic.ts prColumn) ---------- */

// The maintainer can act on it: any design review, and code reviews except their own PRs in a repository that does not approve them with a comment.
const canActOn = (pr: Pr) => pr.column === "review" && (pr.draft || !pr.mine || !!pr.selfApprove);

// A repository the shell has no For you model for yet.
const NO_FOR_YOU: ForYouShown = { needsYou: null, error: null, feedError: null };

// Wide rows: the grid the header and every row share. Compact rows drop Agent and Updated.
const COL = { agent: 168, checks: 112, verdict: 96, updated: 52, action: 96 } as const;

export function ReviewBoard({ q, repo, preview, loginFailed, retrying, openAgent, onOpenProfile }: {
  q: ReturnType<typeof usePrs>; repo: string; preview: PreviewRead | undefined; loginFailed: boolean; retrying: boolean;
  openAgent?: (agentId: string) => void; onOpenProfile(repo: string): void;
}) {
  const queryClient = useQueryClient();
  const pull = useUserRefresh(() => Promise.all([q.refetch(), queryClient.invalidateQueries({ queryKey: MERGE_QUEUE_KEY }), refreshSupervisorDay(() => queryClient.invalidateQueries({ queryKey: SUPERVISOR_DAY_KEY }))]));
  const { c, compact, reduceMotion } = useUi();
  const engines = useContext(RepoEnginesContext);
  // The full list drives every action. While a read failed or has not answered, the local preview stands in for it as
  // plain links; its rows open GitHub only, so no review sheet or action comes from it.
  // The preview expires at the snapshot limit even when no read comes in: a timer renders the screen again then.
  const [now, setNow] = useState(() => Date.now());
  const previewAt = preview?.preview ? Date.parse(preview.preview.at) : null;
  useEffect(() => {
    if (previewAt === null) return;
    const left = previewAt + PREVIEW_MAX_AGE_MS - Date.now();
    if (left <= 0) return;
    const t = setTimeout(() => setNow(Date.now()), left + 1000);
    return () => clearTimeout(t);
  }, [previewAt]);
  const view = prsView({ data: q.data, failed: listHeld({ listError: !!q.error, loginHeld: loginFailed, retrying }), loading: q.isLoading, repo, preview, now });
  const listedPrs = view.kind === "full" ? q.data?.prs ?? NO_PRS : NO_PRS;
  const prs = useMemo(() => reviewsWhileVerifying(listedPrs, engines), [listedPrs, engines]);
  const { focus: focusPr, consume } = useContext(FocusPrContext);
  const [sel, setSel] = useState<{ key: string; snapshot: Pr } | null>(null);
  // The row the sheet is on, as the list has it now; the last copy seen stands in when the PR leaves the list
  // (merged, or its repository failed to load). Then the sheet offers no action: the copy may be a stale head.
  const listed = sel ? prs.find((p) => keyOf(p) === sel.key) ?? null : null;
  const live = sel ? listed ?? sel.snapshot : null;
  // Keep the last copy seen (adjusted during render, as the list changes).
  if (listed && sel && listed !== sel.snapshot) setSel({ key: sel.key, snapshot: listed });
  // A focus request (Review on a Tasks card) opens its PR as soon as the list has it, then is consumed so coming
  // back to For you later does not open it again.
  const target = focusPr ? prs.find((p) => keyOf(p) === focusPr.key) ?? null : null;
  if (target && sel?.key !== keyOf(target)) setSel({ key: keyOf(target), snapshot: target });
  useEffect(() => {
    if (target) consume();
  }, [target, consume]);
  const repos = useContext(ReposContext);
  const forYou = useContext(ForYouContext);
  // Needs you: one source per repository, the server's For you model the shell keeps open. The engine chip scrolls to it.
  const sources = repos.map((repo) => ({ repo, ...(forYou.get(repo.toLowerCase()) ?? NO_FOR_YOU) }));
  // The PRs that Needs you shows: the list sections below leave them out, so no PR shows twice.
  const needsPrs = new Set(sources.flatMap((s) => (s.needsYou?.items ?? []).flatMap((it) => (it.kind === "pr" || it.kind === "mergeHold" ? [`${s.repo.toLowerCase()}#${it.pr}`] : []))));
  // The Merge queue panel's own read decides the handoff: the list and the panel share it, so a PR is never in both.
  const queueRepo = sources[0]?.repo ?? null;
  const queueQuery = useMergeQueue(queueRepo);
  const panelQueues: PanelQueuesRef = useMemo(() => {
    const m = new Map<string, QueueRef | null>();
    if (queueRepo && queueQuery.data) m.set(queueRepo.toLowerCase(), queueQuery.data.mergeQueue);
    return m;
  }, [queueRepo, queueQuery.data]);
  // The PRs to review are Needs you items now; the other sections keep the rest until In flight replaces them.
  const sections = reviewSections(prs, engines, panelQueues)
    .filter((s) => s.key !== "waits")
    .map((s) => ({ ...s, items: s.items.filter((p) => !needsPrs.has(`${p.repo.toLowerCase()}#${p.number}`)) }))
    .filter((s) => s.items.length > 0);
  const open = (pr: Pr) => setSel({ key: keyOf(pr), snapshot: pr });
  const prOf = (repo: string, n: number) => prs.find((x) => x.number === n && sameName(x.repo, repo));
  const needs = useContext(OpenNeedsContext);
  const scroller = useRef<NativeScrollView | null>(null);
  const needsY = useRef(0);
  useEffect(() => {
    if (needs.nonce) scroller.current?.scrollTo({ y: needsY.current, animated: !reduceMotion });
  }, [needs.nonce, reduceMotion]);
  const pad = compact ? space[3] : space[4];
  let body: ReactNode;
  if (view.kind === "preview") body = <PrPreviewList preview={view.preview} />;
  else if (view.kind === "loading") body = <View style={{ padding: pad, gap: space[2] }}><Skeleton /><Skeleton h={56} /><Skeleton h={56} /></View>;
  else if (view.kind === "none") body = null;
  else if (!sections.length) {
    body = null;
  } else {
    body = (
      <>
        {compact ? null : <ReviewHeader />}
        {sections.map((s) => <ReviewSection key={s.key} title={s.title} items={s.items} onOpen={open} openAgent={openAgent} />)}
      </>
    );
  }
  const errors = q.data?.errors ?? [];
  const retry = () => void q.retry();
  return (
    <AgentsProvider items={prs} supervisors={q.data?.supervisors ?? NO_SUPERVISORS} openAgent={openAgent}>
      <ScrollView ref={scroller} style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[6], gap: space[1] }}
        refreshControl={compact ? <RefreshControl refreshing={pull.refreshing} onRefresh={pull.start} tintColor={c.foregroundMuted} /> : undefined}>
        {q.error ? <LoadError what="pull requests" error={q.error} onRetry={retry} />
          : loginFailed ? <Banner text="Couldn't confirm your GitHub login" onRetry={retry} /> : null}
        {errors.map((e) => <Banner key={e.repo} text={`Couldn't load pull requests from ${e.repo}`} detail={e.message} onRetry={retry} />)}
        <View onLayout={(e) => { needsY.current = e.nativeEvent.layout.y; }}>
          <NeedsYou
            sources={sources}
            openAgent={openAgent}
            canOpenReview={(repo, n) => !!prOf(repo, n)}
            onOpenReview={(repo, n) => { const pr = prOf(repo, n); if (pr) open(pr); }}
          />
        </View>
        {body}
        {sources[0] ? <MergeQueuePanel repo={sources[0].repo} /> : null}
        {sources[0] ? <ProvidersPanel key={sources[0].repo} repo={sources[0].repo} snapshot={engines.get(sources[0].repo.toLowerCase())} onOpenProfile={onOpenProfile} /> : null}
        {sources[0] ? <SupervisorDay repo={sources[0].repo} /> : null}
      </ScrollView>
      {live ? <ReviewSheet key={sel!.key} pr={live} listed={!!listed} onClose={() => setSel(null)} /> : null}
    </AgentsProvider>
  );
}

// The local preview: the engine's snapshot of the open PRs as GitHub links, with the time it was taken.
function PrPreviewList({ preview }: { preview: NonNullable<PreviewRead["preview"]> }) {
  const { c } = useUi();
  return (
    <View accessibilityLabel="Pull requests from the local snapshot" style={{ gap: space[1] }}>
      <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, marginTop: space[3], paddingHorizontal: space[3] }}>
        Local snapshot from {age(preview.at)} ago. Links open GitHub.
      </Text>
      {preview.prs.length ? preview.prs.map((p) => (
        <Press key={p.number} accessibilityRole="link" accessibilityLabel={`Open PR #${p.number} on GitHub: ${p.title}`} onPress={() => open(p.url)}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space[3], borderBottomWidth: 1, borderColor: c.border }}>
          <Text numberOfLines={2} style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: type.title.fontWeight, color: c.foreground }}>
            <Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>#{p.number}  </Text>{p.title}
          </Text>
        </Press>
      )) : <Empty title="No open pull requests in the snapshot" />}
    </View>
  );
}

function ReviewHeader() {
  const { c } = useUi();
  const head = (label: string, width?: number) => (
    <Text style={{ width, flex: width ? undefined : 1, fontSize: type.caption.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{label}</Text>
  );
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space[3], paddingHorizontal: space[3], paddingVertical: space[2], borderBottomWidth: 1, borderColor: c.border }}>
      <View style={{ width: 16 }} />
      {head("Pull request")}
      {head("Agent", COL.agent)}
      {head("Checks", COL.checks)}
      {head("Verifier", COL.verdict)}
      {head("Updated", COL.updated)}
      <View style={{ width: COL.action }} />
    </View>
  );
}

// A section folds on `glide` (opacity and a small slide, no height animation); its header names it with a count.
type ReviewPr = Pr & { verifying?: boolean };

function ReviewSection({ title, items, onOpen, openAgent }: { title: string; items: ReviewPr[]; onOpen(pr: ReviewPr): void; openAgent?: (agentId: string) => void }) {
  const { c, reduceMotion } = useUi();
  const [open, setOpen] = useState(true);
  const enter = useEnter(open, { reduceMotion });
  const turn = useAnimatedValue(open ? 1 : 0);
  useEffect(() => {
    if (reduced("translate", reduceMotion)) turn.setValue(open ? 1 : 0);
    else springTo(turn, open ? 1 : 0, "snap");
  }, [open, reduceMotion, turn]);
  return (
    <View style={{ gap: 0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: space[3], marginTop: space[3] }}>
      <Press accessibilityRole="button" aria-expanded={open} accessibilityState={{ expanded: open }} accessibilityLabel={`${open ? "Collapse" : "Expand"} ${title}, ${items.length}`}
        onPress={() => setOpen(!open)} hitSlop={4}
        style={{ minHeight: 40, paddingHorizontal: space[3], borderRadius: radius.control, flexDirection: "row", alignItems: "center", gap: space[2] }}>
        <Animated.View style={{ transform: [{ rotate: turn.interpolate({ inputRange: [0, 1], outputRange: ["-90deg", "0deg"] }) }] }}>
          <Icon name="ChevronDown" size={14} color={c.foregroundMuted} />
        </Animated.View>
        <Text accessibilityRole="header" style={{ fontSize: type.section.fontSize, lineHeight: type.section.lineHeight, fontWeight: type.section.fontWeight, color: c.foreground }}>{title}</Text>
        <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted, fontVariant: TABULAR }}>{items.length}</Text>
      </Press>
      </View>
      {enter.mounted ? (
        <Animated.View style={enter.style}>
          {items.map((pr) => <ReviewRow key={keyOf(pr)} pr={pr} onOpen={() => onOpen(pr)} openAgent={openAgent} />)}
        </Animated.View>
      ) : null}
    </View>
  );
}

// One PR: state icon, #n and title, agent, checks, verifier, age and one action. Pressing the title opens the review sheet.
// A blocked PR takes the Blocked state's colors, whatever section it sits in.
function ReviewRow({ pr, onOpen, openAgent }: { pr: ReviewPr; onOpen(): void; openAgent?: (agentId: string) => void }) {
  const toneFor = useTone();
  return <ToneScope t={pr.blocked ? toneFor(stateFamily(pr.state, pr.state)) : null}><ReviewRowBody pr={pr} onOpen={onOpen} openAgent={openAgent} /></ToneScope>;
}

function ReviewRowBody({ pr, onOpen, openAgent }: { pr: ReviewPr; onOpen(): void; openAgent?: (agentId: string) => void }) {
  const { c, compact, multi, reduceMotion } = useUi();
  const enter = useEnter(true, { appear: true, reduceMotion });
  const highlight = useContext(HighlightContext);
  const liveAgentId = useLiveAgentId(pr);
  const ref = refOf(pr, multi);
  const stage = stageOf(pr);
  const acting = canActOn(pr);
  const agentOpen = !acting && liveAgentId && openAgent ? () => openAgent(liveAgentId) : null;
  const progress = pr.progress ? { line: progressParts(pr.progress, { checks: pr.checks, verdict: pr.verdict }).join(" · "), detail: progressDetail(pr.progress) } : null;
  const icon = pr.blocked ? { name: "OctagonAlert", color: c.statusDanger }
    : pr.column === "review" ? { name: "CircleDot", color: c.statusSuccess }
    : { name: "CircleDashed", color: c.statusWarning };
  const action = acting ? (
    <Btn kind={pr.verdict === "pass" ? "primary" : "secondary"} label="Review" a11y={`Review PR ${ref}`} onPress={onOpen} />
  ) : agentOpen ? (
    <Btn kind="quiet" label="Open agent" a11y={`Open the agent on PR ${ref}`} onPress={agentOpen} />
  ) : (
    <Btn kind="quiet" label="Open" a11y={`Open PR ${ref}`} onPress={onOpen} />
  );
  const { failed, last } = usePrAct(pr);
  const waiting = usePrWaiting(pr);
  const transitionPending = last?.status === "pending" && (last.variables?.kind === "approve" || last.variables?.kind === "own") && last.variables?.headSha === pr.headSha;
  const transition = pr.column === "merge" ? approvalTransitionStatus(pr, transitionPending) : null;
  const flags = (
    <>
      {failed ? <Chip icon="CircleX" tone={c.statusDanger} label={failed.variables.kind === "accept" ? "Accept failed" : failed.variables.kind === "own" ? "Comment failed" : "Approve failed"} /> : null}
      {pr.manual ? <ManualBadge /> : null}
      {stage ? <Chip label={stage} /> : null}
      <WaitingChip waiting={waiting} />
      {pr.mine ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Your PR</Text> : null}
      {pr.column === "review" && pr.changes ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>You requested changes</Text> : null}
    </>
  );
  const titleBlock = (
    <View style={{ flex: 1, minWidth: 0, gap: optical }}>
      <Press accessibilityRole="button" accessibilityLabel={`Open review of PR ${ref}: ${pr.title}`} onPress={onOpen} hover={false}
        title={progress?.detail || undefined}>
        <Text numberOfLines={compact ? 2 : 1} style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: type.title.fontWeight, color: c.foreground }}>
          <Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>{ref}  </Text>{pr.title}
        </Text>
      </Press>
      {pr.blocked ? (
        <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: pr.blocker ? c.foreground : c.foregroundMuted }}>{pr.blocker ? neededPreview(pr.blocker) : "No reason given"}</Text>
      ) : transition ? (
        <Text accessibilityLabel={`Approval status: ${transition}`} numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{transition}</Text>
      ) : progress ? (
        <Text accessibilityLabel={`Progress: ${progress.line}`} numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{progress.line}</Text>
      ) : null}
      {compact ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] + optical }}>{flags}</View> : null}
    </View>
  );
  return (
    <Animated.View style={[enter.style, {
      borderBottomWidth: 1, borderColor: c.border, paddingHorizontal: space[3], paddingVertical: space[2], minHeight: compact ? 64 : 52,
      boxShadow: highlight === keyOf(pr) ? `inset 0 0 0 2px ${c.accent}` : undefined,
    }]}>
      {compact ? (
        <View style={{ gap: space[2] }}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space[2] }}>
            <View style={{ paddingTop: optical }}><Icon name={icon.name} size={16} color={icon.color} /></View>
            {titleBlock}
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space[1] + optical, rowGap: space[1], paddingLeft: space[6] }}>
            <AgentRow item={pr} refText={ref} />
            <ChecksChip pr={pr} hidePending={waiting?.kind === "ci"} />
            <VerdictChip pr={pr} />
            <View style={{ marginLeft: "auto", flexShrink: 0 }}>{action}</View>
          </View>
        </View>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
          <Icon name={icon.name} size={16} color={icon.color} />
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space[2] }}>
            {titleBlock}
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>{flags}</View>
          </View>
          <View style={{ width: COL.agent }}><AgentRow item={pr} refText={ref} /></View>
          <View style={{ width: COL.checks, flexDirection: "row" }}><ChecksChip pr={pr} hidePending={waiting?.kind === "ci"} /></View>
          <View style={{ width: COL.verdict, flexDirection: "row" }}><VerdictChip pr={pr} /></View>
          <Text accessibilityLabel={`Updated ${age(pr.updatedAt)} ago`} style={{ width: COL.updated, fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{age(pr.updatedAt)}</Text>
          <View style={{ width: COL.action, alignItems: "flex-end" }}>{action}</View>
        </View>
      )}
    </Animated.View>
  );
}

// What each action says once it is done, when it fails and while it runs; `own` comments the repository's approve text.
const ACT_DONE: Record<PrAct["kind"], (n: number, selfApprove: string) => string> = {
  accept: (n) => `Accepted #${n}, now ready for review`,
  own: (n, selfApprove) => `Commented ${selfApprove} on #${n}`,
  approve: (n) => `Approved #${n}`,
  // A revise shows its result in the footer, never as a toast.
  revise: (n) => `Approved #${n}`,
};
const ACT_VERB: Record<PrAct["kind"], string> = { accept: "accept", own: "comment on", approve: "approve", revise: "approve" };
const ACT_PENDING: Record<PrAct["kind"], string> = { accept: "Accepting…", own: "Commenting…", approve: "Approving…", revise: "Sending…" };
// A refusal for an old head: an accepted design needs its own words.
const staleMessage = (kind: PrAct["kind"]) => kind === "accept" ? STALE_DESIGN : STALE_HEAD;
function confirmLabel(confirm: ReturnType<typeof approvalConfirmation>, verb: string): ReactNode {
  if (confirm.warning) return confirm.confirmLabel;
  const sha = <Text style={{ fontFamily: MONO }}>{confirm.comment ?? confirm.sha7}</Text>;
  return <>{confirm.comment ? "Comment" : verb} {sha}</>;
}

// The review sheet holds the one action, in two steps and pinned to the head commit: Approve on a code review, or
// Accept on a design review (marks the draft Ready for review). On your own PRs (GitHub forbids self-approval)
// Approve posts the repository's approve comment instead. Hooks stay out here, in the component that renders the Sheet.
function ReviewSheet({ pr, listed, onClose }: { pr: Pr; listed: boolean; onClose(): void }) {
  const selfApprove = pr.selfApprove ?? "";
  const { c, compact, multi, reduceMotion } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const summarize = useRpc(prSummary);
  const toneFor = useTone();
  const approve = useRpc(approvePr);
  const approveOwn = useRpc(selfApprovePr);
  const accept = useRpc(acceptDesign);
  const requestChanges = useRpc(requestChangesPr);
  const manualToggle = useRpc(toggleManual);
  const manualMut = useMutation({
    mutationFn: (manual: boolean) => manualToggle({ repo: pr.repo, kind: "pr", number: pr.number, manual }),
    onMutate: (manual) => applied.prManual(pr, manual),
    onSuccess: (_, manual) => toast.show(manual ? `Took over PR #${pr.number} manually` : `Handed PR #${pr.number} back to APM`, { variant: "success" }),
    onError: (e, manual, id) => {
      applied.drop(id);
      toast.error(`Couldn't ${manual ? "take over" : "hand back"} PR #${pr.number}. ${msg(e)}`);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["apm", "prs"] });
      void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
    },
  });
  const handBack = useHandBack({ onFallback: () => manualMut.mutate(false) });
  const own = pr.mine;
  const design = pr.draft;
  // The head commit the first press pinned (the armed id): the confirming press approves that commit, not a newer head.
  const pin = useConfirm(null);
  const confirmSha = pin.armed;
  // The Revise message box: open while writing; `text` is what Send submits.
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  // A PR that dropped out of the list is shown as last seen, without an action: its head may have moved or it may be merged.
  const sum = useQuery({ queryKey: ["apm", "summary", pr.repo, pr.number, pr.headSha], queryFn: () => summarize({ repo: pr.repo, number: pr.number }), staleTime: SUMMARY_STALE_MS });
  const agents = usePrAgents(pr.repo, pr.number, true);
  const sha = sum.data?.headSha ?? pr.headSha;
  const activeSha = confirmSha ?? sha;
  // The action and commit are fixed when confirmed, so Retry repeats exactly that: after the refetch an accepted
  // design is no longer a draft, and Retry must not turn into Approve.
  const actKey = prActKey(pr.repo, pr.number);
  const mut = useMutation({
    mutationKey: actKey,
    gcTime: APPLIED_TTL_MS, // the sheet closes on the click: keep the result (and a refusal's error) for as long as the overlay lives
    mutationFn: ({ kind, headSha, body }: PrAct) => kind === "revise"
      ? requestChanges({ repo: pr.repo, number: pr.number, headSha, body: body ?? "" })
      : ({ accept, own: approveOwn, approve })[kind]({ repo: pr.repo, number: pr.number, headSha }),
    // The list shows the result at once and keeps showing it until the server does; a refusal drops it (client/applied.ts).
    onMutate: ({ kind, headSha }: PrAct) => applied.prAct(pr, { kind, headSha }),
    // The sheet closed on the click, so these run on the mutation after this component is gone: the toast is the result.
    // A revise keeps its sheet open and shows the sent message and a refusal in the footer instead.
    onSuccess: (_, { kind }) => {
      if (kind === "revise") { setText(""); return; } // the text stays until it is sent: a refused Send reopens the box with it
      toast.show(ACT_DONE[kind](pr.number, selfApprove), { variant: "success" });
    },
    onError: (e, { kind }, id) => {
      applied.drop(id);
      if (kind === "revise") {
        if (isStale(e)) void qc.invalidateQueries({ queryKey: ["apm", "summary", pr.repo, pr.number] });
        return;
      }
      toast.error(`Couldn't ${ACT_VERB[kind]} #${pr.number}. ${isStale(e) ? staleMessage(kind) : msg(e)} Open it in Needs you to retry.`);
      if (isStale(e)) void qc.invalidateQueries({ queryKey: ["apm", "summary", pr.repo, pr.number] });
    },
    // The refetch brings the server's view; the list keeps showing the action until that view has caught up.
    onSettled: () => { pin.clear(); void qc.invalidateQueries({ queryKey: ["apm", "prs"] }); },
  });
  // The failed action's error is read from the mutation cache, not from `mut`: the card moves columns while the action
  // is pending and remounts when it is rolled back, and a fresh useMutation there knows nothing of it. Only the newest
  // action counts, so a later success clears it; a refused action for an older head goes once the head moved on.
  const { last, failed } = usePrAct(pr);
  // Pending comes from the same place: after a refetch brings the card back to To review, the fresh `mut` is idle while
  // the first request still runs, and the buttons must not allow a second one.
  const pending = last?.status === "pending";
  // While the action runs the list already shows the PR as merging or ready, so the button stays for the "…ing" label.
  const canAct = (canActOn(pr) || pending) && listed;
  const confirming = canAct && confirmSha !== null;
  const confirm = approvalConfirmation(pr, activeSha);
  // A plain confirmation falls back after 5 s; a warning one, and one whose action runs, stays armed.
  const { setMs } = pin;
  useEffect(() => { setMs(confirming && !confirm.warning && !pending ? 5000 : null); }, [setMs, confirming, confirm.warning, pending]);
  const stale = failed && isStale(failed.error);
  // The message of the newest Revise, shown once in the footer while it is sent and after (not on a refusal: the error shows).
  // The message box shows only where Revise is offered: a PR that left To review while it was open closes it.
  const boxOpen = writing && canAct && !pending;
  const sent =last?.variables?.kind === "revise" && last.variables.headSha === pr.headSha && last.status !== "error" ?last.variables.body ?? null : null;
  const verb = design ? "Accept" : "Approve";
  // The state pill is left out where the section already says it: PendingReview or PendingDesign in To review. A PR
  // in To review on a passing verdict while still labeled Working shows that label, a PR in Agents revising shows
  // whether it still waits on review or an agent is already revising it, and a PR in the merge column (transitional
  // section, or the sheet opens from a Needs you card or a Tasks button) shows its state.
  const pill = pr.column === "working" || pr.column === "revise" || pr.column === "merge" || (pr.column === "review" && pr.state !== "PendingReview" && pr.state !== "PendingDesign") ? pr.state : null;
  // The pill takes its own state's tone, not the section's: a revised PR in To review still reads as Working.
  const pillTone = toneFor(stateFamily(pill, pr.blocked ? pill : null));
  const stage = stageOf(pr);
  // The confirm grows from the pressed button on `glide`: its notice enters with it.
  const noticeShown = confirming && confirm.warning;
  const notice = useEnter(noticeShown, { reduceMotion });
  const facts: { label: string; value: ReactNode }[] = [
    { label: "Checks", value: <ChecksChip pr={pr} /> },
    ...(verdictShown(pr) ? [{ label: "Verifier", value: <VerdictChip pr={pr} /> }] : []),
    ...(sum.data ? [{ label: "Changes", value: <Text style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{sum.data.stats}</Text> }] : []),
  ];

  // The action row, the confirm step's notice and a failure sit in the footer, outside the scroll area, so confirming
  // and retrying never need a scroll.
  const footer = (
    <>
      {failed ? <InlineError text={stale ? staleMessage(failed.variables.kind) : msg(failed.error)} onRetry={canRetryAct(!!stale, listed) ? () => { mut.mutate(failed.variables); if (failed.variables.kind !== "revise") onClose(); } : undefined} /> : null}
      {sent ? <Text accessibilityLabel="Sent message" style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{sent}</Text> : null}
      {boxOpen ? <Multiline label="Message" hideLabel autoFocus initial={text} onChange={setText} /> : null}
      {notice.mounted && confirm.warning ? (
        <Animated.View accessibilityRole="alert" style={[notice.style, { backgroundColor: c.surface2, borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.control, paddingHorizontal: space[2] + optical, paddingVertical: space[2], gap: space[1] }]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
            <Icon name="TriangleAlert" size={14} color={c.statusWarning} />
            <Text style={{ flex: 1, fontSize: type.meta.fontSize, fontWeight: "600", color: c.statusWarning }}>{confirm.notice}</Text>
          </View>
          <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>
            {confirm.comment ? <>Comments <Text style={{ fontFamily: MONO, color: c.foreground }}>{confirm.comment}</Text> on commit <Text style={{ fontFamily: MONO, color: c.foreground }}>{confirm.sha7}</Text></>
              : <>Commit <Text style={{ fontFamily: MONO, color: c.foreground }}>{confirm.sha7}</Text></>}
          </Text>
        </Animated.View>
      ) : null}
      {/* Two groups: Take over / Open on GitHub, then the decision (Revise, Approve last; or Cancel and the confirm).
          The decision group never wraps. On compact the other group gets its own line above it. */}
      <View style={{ flexDirection: compact ? "column" : "row", justifyContent: "flex-end", alignItems: compact ? "stretch" : "center", gap: space[2] }}>
        {boxOpen || pending || confirming ? null : (
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: compact ? "flex-start" : "flex-end", alignItems: "center", gap: space[2] }}>
            <Btn kind="quiet" icon="Hand" disabled={manualMut.isPending || handBack.checking}
              label={manualMut.isPending ? "Saving…" : pr.manual ? "Hand back to APM" : "Take over manually"}
              a11y={pr.manual ? `Hand PR #${pr.number} back to APM` : `Take over PR #${pr.number} manually`}
              onPress={() => pr.manual ? handBack.begin({ repo: pr.repo, number: pr.number, kind: "pr" }) : manualMut.mutate(true)} />
            <Btn kind="secondary" icon="ExternalLink" label="Open on GitHub" a11y={`Open PR #${pr.number} on GitHub`} onPress={() => open(pr.url)} />
          </View>
        )}
        {boxOpen || confirming || canAct ? (
        <View style={{ flexDirection: "row", flexWrap: "nowrap", justifyContent: "flex-end", alignItems: "center", gap: space[2], flexShrink: 1, minWidth: 0 }}>
          {boxOpen ? (
            <>
              <Btn kind="quiet" label="Cancel" a11y="Cancel revise" onPress={() => { setWriting(false); setText(""); }} />
              <Btn kind="primary" label="Send" a11y={`Send changes requested on PR #${pr.number}`} disabled={!text.trim()}
                onPress={() => { setWriting(false); mut.mutate({ kind: "revise", headSha: sha, body: text.trim() }); }} />
            </>
          ) : null}
          {boxOpen || pending || !confirming ? null : <Btn kind="quiet" label="Cancel" a11y={design ? "Cancel accepting" : "Cancel approval"} onPress={pin.clear} />}
          {canAct && !pending && !confirming && !writing && !own ? (
            <Btn kind="secondary" icon="MessageSquare" label="Revise" a11y={`Request changes on PR #${pr.number}`}
              onPress={() => { clearActErrors(qc, actKey); setWriting(true); }} />
          ) : null}
          {canAct && !boxOpen ? (
            <Btn kind={confirming || pending ? confirm.confirmKind : own ? "primary" : "secondary"} icon={confirming || pending ? undefined : "Check"} disabled={pending} shrink
              a11y={confirming ? confirm.confirmA11y : design ? `Accept design PR #${pr.number}` : `Approve PR #${pr.number}`}
              label={pending ? ACT_PENDING[last!.variables!.kind] : confirming ? confirmLabel(confirm, verb) : verb}
              onPress={() => { if (confirmSha !== null) { mut.mutate({ kind: confirm.actionKind, headSha: confirmSha }); onClose(); } else { clearActErrors(qc, actKey); pin.press(sha); } }} />
          ) : null}
        </View>
        ) : null}
      </View>
    </>
  );

  // The summary, its error with a retry, or a skeleton while it loads.
  const summaryArea = (): ReactNode => {
    if (sum.data) return <Summary pr={pr} data={sum.data} agents={<PrAgents data={agents.data} />} />;
    if (sum.error) return <InlineError text="Couldn't load summary" onRetry={() => void sum.refetch()} />;
    return <View style={{ gap: space[2] }}><Skeleton h={56} /><Skeleton h={56} /></View>;
  };

  return (
    <Sheet title={`${pr.title} ${refOf(pr, multi)}`} open onOpenChange={(o) => { if (!o) onClose(); }} contentContainerStyle={{ gap: space[4] }} footer={footer}>
    <>
      {handBack.sheet}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
        <AgentRow item={pr} refText={refOf(pr, multi)} />
        <Meta label={`by ${pr.author}, updated ${age(pr.updatedAt)} ago`}>{pr.author} · {age(pr.updatedAt)}</Meta>
        {pr.manual ? <ManualBadge /> : null}
        {stage ? <Chip label={stage} /> : null}
        {pr.mine ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>Your PR</Text> : null}
        {pr.column === "review" && pr.changes ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>You requested changes</Text> : null}
        {pill ? (
          <View style={{ backgroundColor: pillTone?.chip ?? c.surface2, borderRadius: radius.control - optical, paddingHorizontal: space[1] + optical }}>
            <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", lineHeight: type.title.lineHeight, color: pillTone?.muted ?? c.foregroundMuted }}>{pill}</Text>
          </View>
        ) : null}
      </View>
      {pr.blocked ? (
        <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: pr.blocker ? c.foreground : c.foregroundMuted }}>
          {pr.blocker ? neededPreview(pr.blocker) : "No reason given"}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[4], padding: space[3], borderRadius: radius.card, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
        {facts.map((f) => (
          <View key={f.label} style={{ gap: space[1], alignItems: "flex-start" }}>
            <Text style={{ fontSize: type.caption.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{f.label}</Text>
            {f.value}
          </View>
        ))}
      </View>
      {summaryArea()}
    </>
    </Sheet>
  );
}

type SummaryData = { stats: string; checks: string[]; files: string[]; verdict: string | null; body: string };

const DESCRIPTION_MAX = 240;

function Summary({ pr, data, agents }: { pr: Pr; data: SummaryData; agents?: ReactNode }) {
  const { c } = useUi();
  const [fullHeight, setFullHeight] = useState(0);
  const mono = { fontFamily: MONO, fontSize: type.meta.fontSize } as const;
  return (
    <>
      {data.verdict ? (
        <Section title="Latest verdict">
          <View style={{ paddingLeft: space[2] + optical, borderLeftWidth: 2, borderColor: c.border }}><Markdown>{data.verdict}</Markdown></View>
        </Section>
      ) : null}
      {data.checks.length ? (
        <Section title="Checks">
          {data.checks.slice(0, 6).map((t, i) => <Text key={i} style={{ fontSize: type.meta.fontSize, color: c.foreground }}>{t}</Text>)}
          {data.checks.length > 6 ? <MoreLink n={data.checks.length - 6} url={`${pr.url}/checks`} /> : null}
        </Section>
      ) : null}
      <Section title="Changes">
        {data.files.slice(0, 8).map((f) => <Text key={f} selectable style={{ ...mono, color: c.foreground }}>{f}</Text>)}
        {data.files.length > 8 ? <MoreLink n={data.files.length - 8} url={`${pr.url}/files`} /> : null}
      </Section>
      {data.body.trim() ? (
        <Section title="Description">
          {/* The inner View is not clamped, so its layout height is the full text: taller than the clip means cut off. */}
          <View style={{ maxHeight: DESCRIPTION_MAX, overflow: "hidden" }}>
            <View onLayout={(e) => setFullHeight(e.nativeEvent.layout.height)}><Markdown>{data.body}</Markdown></View>
          </View>
          {fullHeight > DESCRIPTION_MAX ? <MoreLink label="Read the full description on GitHub" url={pr.url} /> : null}
        </Section>
      ) : null}
      {agents}
    </>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const { c } = useUi();
  return (
    <View style={{ gap: space[1] }}>
      <View style={{ flexDirection: "row", alignItems: "baseline", gap: space[1] + optical }}>
        <Text accessibilityRole="header" style={{ fontSize: type.meta.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{title}</Text>
      </View>
      {children}
    </View>
  );
}
