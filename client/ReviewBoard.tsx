import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useConfirm } from "./useConfirm";
import { closesSheet, stampLabel, stampOf } from "./approved-stamp";
import { StampLayer } from "./ApprovedStamp";
import { useMe } from "./Apm";
import { useT, type MessageKey, type Translate } from "./i18n";
import { useContext, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { Animated, RefreshControl, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { acceptDesign, approvePr, requestChangesPr, keyOf, prSummary, selfApprovePr, STALE_DESIGN, STALE_HEAD, toggleManual, type Pr, type PrSummary } from "../shared/contracts";
import { sameName } from "../shared/helpers.mjs";
import { APPLIED_TTL_MS, applied, prActKey, type PrAct } from "./applied";
import { clearActErrors, isStale, usePrAct } from "./usePrAct";
import { useEnter } from "./motion";
import { Banner, Btn, Chip, InlineError, LoadError, MONO, MoreLink, msg, open, Sheet, TABULAR, useUi, Press, Skeleton, Empty } from "./kit";
import { Meta } from "./Marks";
import { NeedsYou } from "./NeedsYou";
import { needsPrKeys } from "./needs-you";
import { surfaceLocked } from "./kept-locks";
import { InFlight } from "./InFlight";
import { inFlightShown } from "./in-flight";
import { RecentlyMerged } from "./RecentlyMerged";
import type { FollowUpRow, MergedRow } from "../shared/panel.ts";
import { FollowUpEntry, FollowUps } from "./FollowUps";
import { AddFollowUpSheet } from "./FollowUpForms";
import { useKept } from "./kept";
import { ForYouContext, RepoEnginesContext, type ForYouShown } from "./RepoEngines";
import { AgentRow, AgentsProvider } from "./Agents";
import { useHandBack } from "./HandBack";
import { SUMMARY_STALE_MS, useUserRefresh } from "./refresh";
import { PrAgents, usePrAgents } from "./Stats";
import { age, approvalConfirmation, canRetryAct, formatSummaryCheck, formatSummaryStats, neededPreview, reviewsWhileVerifying, stageOf } from "./format";
import { hasAttentionCheck, orderSummaryChecks, verdictSummaryDisplay } from "./review-summary";
import { ChecksChip, VerdictChip, verdictShown } from "./ReviewChips";
import { refreshSupervisorDay, SUPERVISOR_DAY_KEY, SupervisorDay } from "./SupervisorDay";
import { stateFamily } from "./tint";
import { optical, radius, space, type } from "./tokens";
import { usePrs, FocusPrContext, ReposContext, OpenNeedsContext } from "./board-context";
import { NO_PRS, NO_SUPERVISORS, Multiline } from "./TaskBoard";
import { PREVIEW_MAX_AGE_MS, prsView, type PreviewRead } from "./repo-scope";
import { listHeld } from "./login";
import { useTone, refOf, ManualBadge } from "./Board";
import { TAB } from "./tab-timings.ts";
import { useTabFirstContent } from "./useTabTiming";
import { KeptMark } from "./KeptMark";
import { ImageViewer } from "./ImageViewer";
import { PrImages } from "./PrImages";
import { usePrImages, type Gallery } from "./usePrImages";
import { useFocusReturn } from "./useFocusReturn";
import { footerMode } from "./footer-fit";

const noop = () => {};
// The hidden copy a width is measured on does nothing when pressed.
const go = (inert: boolean, fn: () => void) => (inert ? noop : fn);

/* ---------- For you: Needs you, In flight and a review sheet (docs/design.md 2.3, server/logic.ts prColumn) ---------- */

// The maintainer can act on it: any design review, and code reviews except their own PRs in a repository that does not approve them with a comment.
const canActOn = (pr: Pr) => pr.column === "review" && (pr.draft || !pr.mine || !!pr.selfApprove);

const NO_MERGED_ROWS: MergedRow[] = [];
// A repository the shell has no For you model for yet.
const NO_FOLLOW_UPS: FollowUpRow[] = [];
const NO_FOR_YOU: ForYouShown = { needsYou: null, inFlight: null, recentlyMerged: [], followUps: NO_FOLLOW_UPS, acted: [], error: null, feedError: null };

export function ReviewBoard({ q, repo, preview, loginFailed, retrying, openAgent }: {
  q: ReturnType<typeof usePrs>; repo: string; preview: PreviewRead | undefined; loginFailed: boolean; retrying: boolean;
  openAgent?: (agentId: string) => void;
}) {
  const queryClient = useQueryClient();
  const pull = useUserRefresh(() => Promise.all([q.refetch(), refreshSupervisorDay(() => queryClient.invalidateQueries({ queryKey: SUPERVISOR_DAY_KEY }))]));
  const { c, compact, reduceMotion } = useUi();
  const t = useT();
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
    const timer = setTimeout(() => setNow(Date.now()), left + 1000);
    return () => clearTimeout(timer);
  }, [previewAt]);
  const view = prsView({ data: q.data, failed: listHeld({ listError: !!q.error, loginHeld: loginFailed, retrying }), loading: q.isLoading, repo, preview, now, kept: q.keptAt !== null });
  // Kept rows (the last good answer, client/kept-read.ts) open the sheet to read, but the sheet offers no action from them.
  const listedPrs = view.kind === "full" || view.kind === "kept" ? q.data?.prs ?? NO_PRS : NO_PRS;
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
  // In flight: the server's rows, less the PRs that Needs you shows, plus a PR card just acted on that no push placed yet
  // (also while the PR list read fails: the stand-in comes from the For you model, not from the list).
  const inFlight = inFlightShown(sources, needsPrKeys(sources));
  // The first content is Needs you (or the error that stands in for it). The open records the For you feed as cached only when it
  // held data when this tab mounted (the open began then): a feed that was still in flight, or failed, is no cached data.
  const [fedAtOpen] = useState(() => sources[0]?.needsYou != null);
  useTabFirstContent(!!sources[0] && (sources[0].needsYou !== null || sources[0].feedError !== null || sources[0].error !== null), { label: TAB.reviews, cached: fedAtOpen ? "apm.for-you" : undefined });
  const open = (pr: Pr) => setSel({ key: keyOf(pr), snapshot: pr });
  const prOf = (repo: string, n: number) => prs.find((x) => x.number === n && sameName(x.repo, repo));
  const needs = useContext(OpenNeedsContext);
  const scroller = useRef<NativeScrollView | null>(null);
  const needsY = useRef(0);
  useEffect(() => {
    if (needs.nonce) scroller.current?.scrollTo({ y: needsY.current, animated: !reduceMotion });
  }, [needs.nonce, reduceMotion]);
  // The follow-up list replaces the For you cards while it is open (design 12.1); the open view survives a tab switch (client/kept.ts).
  // The kept value names its repository, so another repository shows the cards.
  const [kept, setKept] = useKept<{ repo: string; open: boolean; id: string | null }>("followUp.view", { repo: "", open: false, id: null });
  const key = repo.toLowerCase();
  const follow = kept.repo === key ? kept : { repo: key, open: false, id: null };
  const setFollow = (v: { open: boolean; id: string | null }) => setKept({ repo: key, ...v });
  const followUps = forYou.get(key)?.followUps ?? NO_FOLLOW_UPS;
  const followOpen = follow.open;
  const [addDraft, setAddDraft] = useState<{ subject?: number; title?: string } | null>(null);
  // A jump to Needs you (sidebar or notification) closes the follow-up list, or the cards it scrolls to would not be on screen.
  const seenNonce = useRef(needs.nonce);
  useEffect(() => {
    if (needs.nonce === seenNonce.current) return;
    seenNonce.current = needs.nonce;
    setKept({ repo: key, open: false, id: null });
  }, [needs.nonce, key, setKept]);
  const pad = compact ? space[3] : space[4];
  // The local preview lists every open PR as a GitHub link, so In flight stays out while it shows. In flight comes from
  // the For you model, so it does not wait for the PR list; a row the list does not have yet opens GitHub.
  const body = view.kind === "preview" ? <PrPreviewList preview={view.preview} />
    : <InFlight items={inFlight} prOf={prOf} onOpenReview={open} openAgent={openAgent} />;
  const errors = q.data?.errors ?? [];
  const retry = () => void q.retry();
  return (
    <AgentsProvider items={prs} supervisors={q.data?.supervisors ?? NO_SUPERVISORS} openAgent={openAgent}>
      <ScrollView ref={scroller} style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[6], gap: space[1] }}
        refreshControl={compact ? <RefreshControl refreshing={pull.refreshing} onRefresh={pull.start} tintColor={c.foregroundMuted} /> : undefined}>
        {view.kind === "kept" ? <KeptMark at={q.keptAt} inset={false} /> : null}
        {q.error ? <LoadError what={t("review.loadWhat")} error={q.error} onRetry={retry} />
          : loginFailed ? <Banner text={t("review.loginFailed")} onRetry={retry} /> : null}
        {errors.map((e) => <Banner key={e.repo} text={t("review.repoLoadFailed", { repo: e.repo })} detail={e.message} onRetry={retry} />)}
        {followOpen ? (
          <FollowUps repo={repo} rows={followUps} locked={surfaceLocked("followUpList", { forYou: forYou.get(key) })} selectedId={follow.id} addOpen={addDraft !== null} onSelect={(id) => setFollow({ open: true, id })} onAdd={() => setAddDraft({})} onBack={() => setFollow({ open: false, id: null })} />
        ) : (
          <>
            <FollowUpEntry count={followUps.length} onOpen={() => setFollow({ open: true, id: null })} />
            <View onLayout={(e) => { needsY.current = e.nativeEvent.layout.y; }}>
              <NeedsYou
                sources={sources}
                openAgent={openAgent}
                canOpenReview={(repo, n) => !!prOf(repo, n)}
                onOpenReview={(repo, n) => { const pr = prOf(repo, n); if (pr) open(pr); }}
                onOpenFollowUp={(_, id) => setFollow({ open: true, id })}
              />
            </View>
            {body}
          </>
        )}
        {view.kind === "preview" ? null : <RecentlyMerged repo={repo} model={forYou.get(repo.toLowerCase())?.recentlyMerged ?? NO_MERGED_ROWS} onFollowUp={(row) => setAddDraft({ subject: row.pr, title: row.title ?? "" })} />}
        {sources[0] ? <SupervisorDay repo={sources[0].repo} /> : null}
      </ScrollView>
      {live ? <ReviewSheet key={sel!.key} pr={live} listed={!!listed && view.kind === "full"} canSend={() => !q.keptNow()} onClose={() => setSel(null)} /> : null}
      {addDraft ? <AddFollowUpSheet repo={repo} initialSubject={addDraft.subject} initialTitle={addDraft.title} onAdded={(id) => { setAddDraft(null); setFollow({ open: true, id }); }} onClose={() => setAddDraft(null)} /> : null}
    </AgentsProvider>
  );
}

// The local preview: the engine's snapshot of the open PRs as GitHub links, with the time it was taken.
function PrPreviewList({ preview }: { preview: NonNullable<PreviewRead["preview"]> }) {
  const { c } = useUi();
  const t = useT();
  return (
    <View accessibilityLabel={t("review.snapshot.label")} style={{ gap: space[1] }}>
      <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, marginTop: space[3], paddingHorizontal: space[3] }}>
        {t("review.snapshot.note", { age: age(preview.at, undefined, t) })}
      </Text>
      {preview.prs.length ? preview.prs.map((p) => (
        <Press key={p.number} accessibilityRole="link" accessibilityLabel={t("review.snapshot.open", { n: p.number, title: p.title })} onPress={() => open(p.url)}
          style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space[3], borderBottomWidth: 1, borderColor: c.border }}>
          <Text numberOfLines={2} style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: type.title.fontWeight, color: c.foreground }}>
            <Text style={{ color: c.foregroundMuted, fontVariant: TABULAR }}>#{p.number}  </Text>{p.title}
          </Text>
        </Press>
      )) : <Empty title={t("review.snapshot.empty")} />}
    </View>
  );
}

// What each action says once it is done, when it fails and while it runs; `own` comments the repository's approve text.
// The messages are catalog keys, translated where a component has `t`; each takes `n` (the PR number) and, for `own`, `text`.
const ACT_DONE: Record<PrAct["kind"], MessageKey> = {
  accept: "review.act.accepted",
  own: "review.act.commented",
  approve: "review.act.approved",
  // A revise shows its result in the footer, never as a toast.
  revise: "review.act.approved",
};
const ACT_FAILED: Record<PrAct["kind"], MessageKey> = { accept: "review.act.acceptFailed", own: "review.act.commentFailed", approve: "review.act.approveFailed", revise: "review.act.approveFailed" };
const ACT_PENDING: Record<PrAct["kind"], MessageKey> = { accept: "review.act.accepting", own: "review.act.commenting", approve: "review.act.approving", revise: "review.act.sending" };
// A refusal for an old head: an accepted design needs its own words.
const staleMessage = (kind: PrAct["kind"]) => kind === "accept" ? STALE_DESIGN : STALE_HEAD;
function confirmLabel(confirm: ReturnType<typeof approvalConfirmation>, verb: string, t: Translate): ReactNode {
  if (confirm.warning) return confirm.confirmLabel;
  const sha = <Text style={{ fontFamily: MONO }}>{confirm.comment ?? confirm.sha7}</Text>;
  return <>{confirm.comment ? t("review.sheet.comment") : verb} {sha}</>;
}

// The review sheet holds the one action, in two steps and pinned to the head commit: Approve on a code review, or
// Accept on a design review (marks the draft Ready for review). On your own PRs (GitHub forbids self-approval)
// Approve posts the repository's approve comment instead. Hooks stay out here, in the component that renders the Sheet.
function ReviewSheet({ pr, listed, canSend, onClose }: { pr: Pr; listed: boolean; canSend(): boolean; onClose(): void }) {
  const selfApprove = pr.selfApprove ?? "";
  const { c, multi, reduceMotion } = useUi();
  const qc = useQueryClient();
  const toast = useToast();
  const t = useT();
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
    onSuccess: (_, manual) => toast.show(t(manual ? "review.manual.tookOver" : "review.manual.handedBack", { n: pr.number }), { variant: "success" }),
    onError: (e, manual, id) => {
      applied.drop(id);
      toast.error(t(manual ? "review.manual.takeOverFailed" : "review.manual.handBackFailed", { n: pr.number, error: msg(e) }));
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ["apm", "prs"] });
      void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
    },
  });
  const handBack = useHandBack({ onFallback: () => manualMut.mutate(false) });
  // Take over / Hand back write the PR's Manual state: they ask the list again at the press, like `send` below.
  const onManual = () => {
    if (!canSend()) return;
    if (pr.manual) handBack.begin({ repo: pr.repo, number: pr.number, kind: "pr" });
    else manualMut.mutate(true);
  };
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
  // The images of the PR body: the hook lives here, not in the sheet's content (host Modal content has no query context on native).
  const gallery = usePrImages(pr.repo, pr.number, sha, sum.data?.images ?? []);
  // Close returns focus to the thumbnail that opened the viewer. The sheet stays mounted under the viewer, so its scroll position stays.
  const rememberOpener = useFocusReturn(gallery.open !== null);
  const openImage = (index: number) => { rememberOpener(); gallery.setOpen(index); };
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
      toast.show(t(ACT_DONE[kind], { n: pr.number, text: selfApprove }), { variant: "success" });
    },
    onError: (e, { kind }, id) => {
      applied.drop(id);
      if (kind === "revise") {
        if (isStale(e)) void qc.invalidateQueries({ queryKey: ["apm", "summary", pr.repo, pr.number] });
        return;
      }
      toast.error(t(ACT_FAILED[kind], { n: pr.number, reason: isStale(e) ? staleMessage(kind) : msg(e) }));
      if (isStale(e)) void qc.invalidateQueries({ queryKey: ["apm", "summary", pr.repo, pr.number] });
    },
    // The refetch brings the server's view; the list keeps showing the action until that view has caught up.
    onSettled: () => { pin.clear(); void qc.invalidateQueries({ queryKey: ["apm", "prs"] }); },
  });
  // The failed action's error is read from the mutation cache, not from `mut`: the card moves columns while the action
  // is pending and remounts when it is rolled back, and a fresh useMutation there knows nothing of it. Only the newest
  // action counts, so a later success clears it; a refused action for an older head goes once the head moved on.
  const { last, failed } = usePrAct(pr);
  // The one place an action leaves the sheet (confirm, Retry and Send): it asks the list at the moment of the press, so an
  // open sheet cannot send while the list shows only kept data (client/kept-read.ts).
  const send = (act: PrAct) => {
    if (!canSend()) return false;
    mut.mutate(act);
    return true;
  };
  // Pending comes from the same place: after a refetch brings the card back to To review, the fresh `mut` is idle while
  // the first request still runs, and the buttons must not allow a second one.
  const pending = last?.status === "pending";
  // While the action runs the list already shows the PR as merging or ready, so the button stays for the "…ing" label.
  const canAct = (canActOn(pr) || pending) && listed;
  const confirming = canAct && confirmSha !== null;
  const confirm = approvalConfirmation(pr, activeSha, t);
  // A plain confirmation falls back after 5 s; a warning one, and one whose action runs, stays armed.
  const { setMs } = pin;
  useEffect(() => { setMs(confirming && !confirm.warning && !pending ? 5000 : null); }, [setMs, confirming, confirm.warning, pending]);
  const stale = failed && isStale(failed.error);
  // The Approved stamp (docs/design.md 2.3.2a): the sheet stays open after a confirmed Approve and shows it in place of the
  // Approve and Revise actions. A confirmed approve of this head counts once the server accepted it (while it runs the footer
  // keeps the disabled "Approving…" button, and a refusal shows its error and no stamp); an approved-at-head PR shows it at
  // rest when the sheet opens. The server's fact (In flight row, Needs you item) names a supervisor approval, and counts only
  // for the head this sheet shows. The Approve and Revise buttons leave only for an approval of the user's own.
  const me = useMe(pr.repo);
  const fact = useContext(ForYouContext).get(pr.repo.toLowerCase());
  const factOf = fact?.inFlight?.find((r) => r.pr === pr.number)?.approval
    ?? fact?.needsYou?.items.flatMap((it) => (it.kind === "pr" && it.pr === pr.number && it.approval ? [it.approval] : []))[0];
  const approval = factOf?.head === pr.headSha ? factOf : undefined;
  const sentApprove = !design && (last?.variables?.kind === "approve" || last?.variables?.kind === "own") && last.variables.headSha === pr.headSha && last.status === "success";
  const mine = sentApprove || pr.approved;
  const stamp = mine || approval ? stampOf({ approval, mine, me }) : null;
  // An approve sent from this sheet instance: only this one plays the landing; a sheet opened later on an approved PR shows it at rest.
  const [justSent, setJustSent] = useState(false);
  // When the stamp replaces the focused Approve button, focus moves to the stamp box, which also announces itself (live region).
  const stampBox = useRef<View>(null);
  const stamped = Boolean(stamp);
  useEffect(() => {
    if (justSent && stamped) (stampBox.current as unknown as { focus?: () => void } | null)?.focus?.();
  }, [justSent, stamped]);
  // The message of the newest Revise, shown once in the footer while it is sent and after (not on a refusal: the error shows).
  // The message box shows only where Revise is offered: a PR that left To review while it was open closes it.
  const boxOpen = writing && canAct && !pending;
  const sent =last?.variables?.kind === "revise" && last.variables.headSha === pr.headSha && last.status !== "error" ?last.variables.body ?? null : null;
  const verb = t(design ? "review.sheet.accept" : "review.sheet.approve");
  // The state pill is left out where the column already says it: PendingReview or DesignReview in To review. A PR
  // in To review on a passing verdict while still labeled Working shows that label, a PR in the revise or working
  // column shows whether it still waits on review or an agent is already revising it, and a PR in the merge column
  // (opened from In flight, a Needs you card or a Tasks button) shows its state.
  const pill = pr.column === "working" || pr.column === "revise" || pr.column === "merge" || (pr.column === "review" && pr.state !== "PendingReview" && pr.state !== "DesignReview") ? pr.state : null;
  // The pill takes its own state's tone, not the section's: a revised PR in To review still reads as Working.
  const pillTone = toneFor(stateFamily(pill, pr.blocked ? pill : null));
  const stage = stageOf(pr, t);
  // The confirm grows from the pressed button on `glide`: its notice enters with it.
  const noticeShown = confirming && confirm.warning;
  const notice = useEnter(noticeShown, { reduceMotion });
  // The Verifier chip shows when the PR has a verdict; the summary then leaves the verdict word out.
  const chipShown = verdictShown(pr) && pr.verdict !== null;
  const facts: { labelKey: MessageKey; value: ReactNode }[] = [
    ...(pr.checks !== "none" ? [{ labelKey: "review.sheet.checks" as const, value: <ChecksChip pr={pr} /> }] : []),
    ...(chipShown ? [{ labelKey: "review.sheet.verifier" as const, value: <VerdictChip pr={pr} /> }] : []),
    ...(sum.data ? [{ labelKey: "review.sheet.changes" as const, value: <Text style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{formatSummaryStats(sum.data.stats, t)}</Text> }] : []),
  ];

  // The footer groups. Take over / Open on GitHub hide while a confirm, a pending action or the Revise box shows.
  const showLeft = !(boxOpen || pending || confirming);
  const showDecision = !(stamp && mine) && (boxOpen || confirming || canAct);
  const [fit, setFit] = useState({ avail: 0, labels: 0, icons: 0, decision: 0 });
  const measure = (key: "labels" | "icons" | "decision", w: number) => { const v = Math.ceil(w); setFit((f) => (f[key] === v ? f : { ...f, [key]: v })); };
  const mode = footerMode({ ...fit, decision: showDecision ? fit.decision : 0, gap: space[2] });
  const stacked = showLeft && showDecision && mode === "stacked";
  // `inert` builds the hidden copy the width is measured on: it cannot be pressed and is not read out.
  const leftGroup = (labels: boolean, inert = false) => {
    const manualLabel = manualMut.isPending ? t("review.manual.saving") : pr.manual ? t("review.manual.handBack") : t("review.manual.takeOver");
    const githubLabel = t("review.sheet.openGithub");
    return (
      <>
        <Btn kind="quiet" icon="Hand" disabled={inert || manualMut.isPending || handBack.checking || !canSend()} label={labels ? manualLabel : null} title={labels ? undefined : manualLabel}
          a11y={pr.manual ? t("review.manual.handBackA11y", { n: pr.number }) : t("review.manual.takeOverA11y", { n: pr.number })}
          onPress={inert ? noop : onManual} />
        <Btn kind="quiet" icon="ExternalLink" disabled={inert} label={labels ? githubLabel : null} title={labels ? undefined : githubLabel} a11y={t("review.sheet.openGithubA11y", { n: pr.number })} onPress={inert ? noop : () => open(pr.url)} />
      </>
    );
  };
  // The decision buttons, the main one last. Approve or Accept is the one `accent` button; Revise is `secondary`.
  const boxButtons = (inert: boolean) => boxOpen ? [
    <Btn key="cancelRevise" kind="quiet" label={t("common.cancel")} a11y={t("review.sheet.cancelRevise")} disabled={inert} onPress={go(inert, () => { setWriting(false); setText(""); })} />,
    <Btn key="send" kind="primary" label={t("review.sheet.send")} a11y={t("review.sheet.sendA11y", { n: pr.number })} disabled={inert || !text.trim()}
      onPress={go(inert, () => { setWriting(false); send({ kind: "revise", headSha: sha, body: text.trim() }); })} />,
  ] : !pending && confirming ? [
    <Btn key="cancel" kind="quiet" label={t("common.cancel")} a11y={t(design ? "review.sheet.cancelAccepting" : "review.sheet.cancelApproval")} disabled={inert} onPress={go(inert, pin.clear)} />,
  ] : [];
  const reviseButton = (inert: boolean) => canAct && !pending && !confirming && !writing && !own ? [
    <Btn key="revise" kind="secondary" icon="MessageSquare" label={t("review.sheet.revise")} a11y={t("review.sheet.reviseA11y", { n: pr.number })} disabled={inert}
      onPress={go(inert, () => { clearActErrors(qc, actKey); setWriting(true); })} />,
  ] : [];
  const mainButton = (inert: boolean) => canAct && !boxOpen ? [
    <Btn key="main" kind={confirming || pending ? confirm.confirmKind : "accent"} icon={confirming || pending ? undefined : "Check"} disabled={inert || pending} shrink
      a11y={confirming ? confirm.confirmA11y : t(design ? "review.sheet.acceptA11y" : "review.sheet.approveA11y", { n: pr.number })}
      label={pending ? t(ACT_PENDING[last!.variables!.kind]) : confirming ? confirmLabel(confirm, verb, t) : verb}
      onPress={go(inert, () => { if (confirmSha !== null) { if (send({ kind: confirm.actionKind, headSha: confirmSha })) { if (closesSheet(confirm.actionKind)) onClose(); else setJustSent(true); } } else { clearActErrors(qc, actKey); pin.press(sha); } })} />,
  ] : [];
  const decisionButtons = (inert: boolean): ReactElement[] => [...boxButtons(inert), ...reviseButton(inert), ...mainButton(inert)];

  // The action row, the confirm step's notice and a failure sit in the footer, outside the scroll area, so confirming
  // and retrying never need a scroll.
  const footer = (
    <>
      {failed ? <InlineError text={stale ? staleMessage(failed.variables.kind) : msg(failed.error)} onRetry={canRetryAct(!!stale, listed) ? () => { if (send(failed.variables)) { if (closesSheet(failed.variables.kind)) onClose(); else if (failed.variables.kind !== "revise") setJustSent(true); } } : undefined} /> : null}
      {sent ? <Text accessibilityLabel={t("review.sheet.sentMessage")} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{sent}</Text> : null}
      {boxOpen ? <Multiline label={t("review.sheet.message")} hideLabel autoFocus initial={text} onChange={setText} /> : null}
      {notice.mounted && confirm.warning ? (
        <Animated.View accessibilityRole="alert" style={[notice.style, { backgroundColor: c.surface2, borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.control, paddingHorizontal: space[2] + optical, paddingVertical: space[2], gap: space[1] }]}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[1] + optical }}>
            <Icon name="TriangleAlert" size={14} color={c.statusWarning} />
            <Text style={{ flex: 1, fontSize: type.meta.fontSize, fontWeight: "600", color: c.statusWarning }}>{confirm.notice}</Text>
          </View>
          <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>
            {confirm.comment ? <>{t("review.sheet.comments")} <Text style={{ fontFamily: MONO, color: c.foreground }}>{confirm.comment}</Text> {t("review.sheet.onCommit")} <Text style={{ fontFamily: MONO, color: c.foreground }}>{confirm.sha7}</Text></>
              : <>{t("review.sheet.commit")} <Text style={{ fontFamily: MONO, color: c.foreground }}>{confirm.sha7}</Text></>}
          </Text>
        </Animated.View>
      ) : null}
      {/* One row, two zones (docs/design.md 2.3.2): Take over / Open on GitHub at the left edge, the decision (Revise, then
          Approve as the one filled button; or Cancel and the confirm) at the right edge. The measured footer width picks the
          layout (client/footer-fit.ts). The groups are measured on hidden copies, so the picked layout does not change them. */}
      <View onLayout={(e) => { const w = Math.floor(e.nativeEvent.layout.width); setFit((f) => (f.avail === w ? f : { ...f, avail: w })); }}
        style={{ flexDirection: stacked ? "column" : "row", justifyContent: showLeft ? "space-between" : "flex-end", alignItems: stacked ? "stretch" : "center", gap: space[2] }}>
        {showLeft ? <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>{leftGroup(mode === "labels" || (stacked && fit.labels <= fit.avail))}</View> : null}
        {showDecision ? (
          <View style={{ flexDirection: "row", flexWrap: "nowrap", justifyContent: stacked ? "space-between" : "flex-end", alignItems: "center", gap: space[2], flexShrink: 1, minWidth: 0 }}>
            {decisionButtons(false).map((b) => (stacked ? <View key={b.key} style={{ flex: 1, minWidth: 0 }}>{b}</View> : b))}
          </View>
        ) : null}
        {showLeft ? (
          <View aria-hidden pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden
            style={{ position: "absolute", left: 0, top: 0, width: "100%", height: 0, overflow: "hidden", opacity: 0, flexDirection: "row", alignItems: "flex-start" }}>
            <View onLayout={(e) => measure("labels", e.nativeEvent.layout.width)} style={{ flexDirection: "row", flexShrink: 0, gap: space[2] }}>{leftGroup(true, true)}</View>
            <View onLayout={(e) => measure("icons", e.nativeEvent.layout.width)} style={{ flexDirection: "row", flexShrink: 0, gap: space[2] }}>{leftGroup(false, true)}</View>
            <View onLayout={(e) => measure("decision", showDecision ? e.nativeEvent.layout.width : 0)} style={{ flexDirection: "row", flexShrink: 0, gap: space[2] }}>{showDecision ? decisionButtons(true) : null}</View>
          </View>
        ) : null}
      </View>
    </>
  );

  // The summary, its error with a retry, or a skeleton while it loads.
  const summaryArea = (): ReactNode => {
    if (sum.data) return <Summary pr={pr} data={sum.data} gallery={gallery} onOpenImage={openImage} chipShown={chipShown} agents={<PrAgents data={agents.data} />} />;
    if (sum.error) return <InlineError text={t("review.sheet.summaryFailed")} onRetry={() => void sum.refetch()} />;
    return <View style={{ gap: space[2] }}><Skeleton h={56} /><Skeleton h={56} /></View>;
  };

  const updatedAge = age(pr.updatedAt, undefined, t);
  return (
    <>
    <Sheet title={`${pr.title} ${refOf(pr, multi)}`} open onOpenChange={(o) => { if (!o && gallery.open === null) onClose(); /* Escape with the viewer open closes the viewer only */ }} contentContainerStyle={{ gap: space[4] }} footer={footer}>
    <>
      {handBack.sheet}
      {stamp ? (
        <View ref={stampBox} accessible accessibilityLiveRegion="polite" tabIndex={-1} accessibilityLabel={stampLabel(stamp, t)}
          style={{ position: "relative", minHeight: 96, borderRadius: radius.card, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1, overflow: "hidden" }}>
          <StampLayer stamp={stamp} label="" animate={justSent} />
        </View>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
        <AgentRow item={pr} refText={refOf(pr, multi)} />
        <Meta label={t("review.sheet.meta", { author: pr.author, age: updatedAge })}>{pr.author} · {updatedAge}</Meta>
        {pr.manual ? <ManualBadge /> : null}
        {stage ? <Chip label={stage} /> : null}
        {pr.mine ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("review.sheet.yourPr")}</Text> : null}
        {pr.column === "review" && pr.changes ? <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", color: c.foregroundMuted }}>{t("review.sheet.youRequestedChanges")}</Text> : null}
        {pill ? (
          <View style={{ backgroundColor: pillTone?.chip ?? c.surface2, borderRadius: radius.control - optical, paddingHorizontal: space[1] + optical }}>
            <Text style={{ fontSize: type.meta.fontSize, fontWeight: "500", lineHeight: type.title.lineHeight, color: pillTone?.muted ?? c.foregroundMuted }}>{pill}</Text>
          </View>
        ) : null}
      </View>
      {pr.blocked ? (
        <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: pr.blocker ? c.foreground : c.foregroundMuted }}>
          {pr.blocker ? neededPreview(pr.blocker) : t("review.sheet.noReason")}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[4], padding: space[3], borderRadius: radius.card, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
        {facts.map((f) => (
          <View key={f.labelKey} style={{ gap: space[1], alignItems: "flex-start" }}>
            <Text style={{ fontSize: type.caption.fontSize, fontWeight: "600", color: c.foregroundMuted }}>{t(f.labelKey)}</Text>
            {f.value}
          </View>
        ))}
      </View>
      {summaryArea()}
    </>
    </Sheet>
    <ImageViewer gallery={gallery} />
    </>
  );
}

type SummaryData = Omit<PrSummary, "headSha">;

const DESCRIPTION_MAX = 240;

function Summary({ pr, data, gallery, onOpenImage, chipShown, agents }: { pr: Pr; data: SummaryData; gallery: Gallery; onOpenImage(index: number): void; chipShown: boolean; agents?: ReactNode }) {
  const { c } = useUi();
  const t = useT();
  const [fullHeight, setFullHeight] = useState(0);
  const [checksOpen, setChecksOpen] = useState(false);
  const verdict = verdictSummaryDisplay(data.verdict, chipShown);
  // The facts box says "Checks passed". The list shows by itself only for a failed or running check.
  const attention = hasAttentionCheck(data.checks, pr.checks);
  const checks = orderSummaryChecks(data.checks);
  const mono = { fontFamily: MONO, fontSize: type.meta.fontSize } as const;
  return (
    <>
      {verdict ? (
        <Section title={t("review.sheet.latestVerdict")}>
          {verdict.kind === "markdown"
            ? <View style={{ paddingLeft: space[2] + optical, borderLeftWidth: 2, borderColor: c.border }}><Markdown>{verdict.text}</Markdown></View>
            : <Text style={{ fontSize: type.meta.fontSize, color: c.foreground }}>{t(verdict.key)}</Text>}
        </Section>
      ) : null}
      {data.checks.length && !attention ? (
        <View style={{ alignItems: "flex-start" }}>
          <Btn kind="quiet" iconRight={checksOpen ? "ChevronDown" : "ChevronRight"} expanded={checksOpen} label={t("review.sheet.checkDetails")}
            a11y={t(checksOpen ? "review.sheet.hideCheckDetailsA11y" : "review.sheet.showCheckDetailsA11y")} onPress={() => setChecksOpen((o) => !o)} />
        </View>
      ) : null}
      {data.checks.length && (attention || checksOpen) ? (
        <Section title={t("review.sheet.checks")}>
          {checks.slice(0, 6).map((check, i) => <Text key={i} style={{ fontSize: type.meta.fontSize, color: c.foreground }}>{formatSummaryCheck(check, t)}</Text>)}
          {checks.length > 6 ? <MoreLink n={checks.length - 6} url={`${pr.url}/checks`} /> : null}
        </Section>
      ) : null}
      <Section title={t("review.sheet.changes")}>
        {data.files.slice(0, 8).map((f) => <Text key={f} selectable style={{ ...mono, color: c.foreground }}>{f}</Text>)}
        {data.files.length > 8 ? <MoreLink n={data.files.length - 8} url={`${pr.url}/files`} /> : null}
      </Section>
      {data.body.trim() ? (
        <Section title={t("review.sheet.description")}>
          {/* The inner View is not clamped, so its layout height is the full text: taller than the clip means cut off. */}
          <View style={{ maxHeight: DESCRIPTION_MAX, overflow: "hidden" }}>
            <View onLayout={(e) => setFullHeight(e.nativeEvent.layout.height)}><Markdown>{data.body}</Markdown></View>
          </View>
          {fullHeight > DESCRIPTION_MAX ? <MoreLink label={t("review.sheet.readFull")} url={pr.url} /> : null}
        </Section>
      ) : null}
      {/* Below the clip, so an image after the excerpt still shows: all the images of the full body, in body order. */}
      {data.images.length ? (
        <Section title={t("review.images.title")}>
          <PrImages gallery={gallery} onOpen={onOpenImage} />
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
