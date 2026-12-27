// One scan of the repository's workflow state, shared by `status`, `pool`, the scheduled report and the engine's GitHub
// signals. Zero LLM tokens.
import { backlogCandidates, backlogTypeExclusions, blockedReply, hasManualLabel, isEpic, isMaintainer, isSignalItem, issueFromBranch, phaseOf, STATES, queueOrder, resumeSignal, typeReasonText, userSignal } from "./protocol.mjs";
import { providerNames } from "./providers.mjs";
import { ciState } from "./engine/snapshot.mjs";
import { filedChildren } from "./engine/publisher.mjs";
import { PARKED_LABEL, parkedWork } from "./parked.mjs";
import { verifiedFor } from "./verdict.mjs";
import { deferredIssues } from "./config/runtime.mjs";
import { subscriptionOf, subscriptionText } from "./engine/subscription.mjs";
import { placePrReview } from "../../shared/review-placement.mjs";
import { classifyForYou } from "../../shared/for-you.mjs";
import { labelNames } from "../../shared/queue-order.mjs";

const byTime = (items) => [...items].sort((a, b) => a.at.localeCompare(b.at));

export const signalOpts = (config) => ({ maintainers: config.maintainers, agents: providerNames(config), approveCommand: config.approveCommand });

// A PR's signal. A design draft that a maintainer converted to Ready for review is accepted ("design-ok").
export function prSignal(items, pr, opts) {
  const phased = byTime(items).filter((i) => phaseOf(i.body));
  const last = phased.at(-1);
  if (!pr.isDraft && last && phaseOf(last.body) === "design-review") return { action: "design-ok", at: last.at };
  return userSignal(items, { ...opts, prAuthor: pr.author, headAt: pr.headAt, headSha: pr.headSha });
}

// A maintainer spoke, then an agent posted a phase marker without answering: the reply may be buried.
export function isBuried(items, opts) {
  const all = byTime(items);
  const lastUser = all.findLastIndex((i) => isSignalItem(i, opts));
  return lastUser >= 0 && all.slice(lastUser + 1).some((i) => phaseOf(i.body));
}

// The newest comment is a maintainer's and nobody answered it.
export const isUnanswered = (items, opts) => {
  const last = byTime(items).at(-1);
  return Boolean(last && isSignalItem(last, opts));
};

// Whether a PR waits on the maintainer: delegates to the shared placement rules (shared/review-placement.mjs).
export function awaitsMaintainer({ pr = 0, headSha = null, isDraft = false, phase = null, verdict = null, ci = "none", conflicting = false, approved = false, engine = null }) {
  return placePrReview({
    pr,
    headSha,
    isDraft,
    phase,
    verdict: verdict ?? "none",
    checks: ci,
    conflicting,
    approved,
    engine,
  }).readyForReview;
}

// Backlog candidates (backlogCandidates) for these open issues; linked: issue numbers an open PR works on.
export function backlogOf(config, gh, issues, linked) {
  const skip = new Set(deferredIssues(config.root, { issues }));
  const open = new Set(issues.map((i) => i.number));
  return backlogCandidates(issues, { open, skip, linked, parked: parkedWork(issues), dependsPattern: config.dependsPattern, catalog: config.labels, issueTypes: config.issueTypes, exclude: config.dispatch.backlog.exclude, trust: config, labeler: (n) => gh.labeler(n, "Backlog") });
}

// gh: makeGh(root). withUnanswered reads comments of every open issue (slower).
export function scan(config, gh, { withUnanswered = false } = {}) {
  const opts = signalOpts(config);
  const issues = gh.openIssues();
  const open = new Set(issues.map((i) => i.number));
  const manualIssues = new Set(issues.filter(hasManualLabel).map((i) => i.number));
  const rawPrs = gh.openPrs();
  const manualPrIssues = new Set(rawPrs.filter(hasManualLabel).map((p) => issueFromBranch(config.branchPrefix, p.headRefName)).filter(Boolean));
  const isManualIssue = (n) => manualIssues.has(n) || manualPrIssues.has(n);
  let defaultBranch;
  const prs = rawPrs
    // A PR still labeled Working is the agent's (e.g. being revised), not yet the maintainer's to review.
    .map((pr) => ({ number: pr.number, title: pr.title, handedBack: labelNames(pr).includes("PendingReview") || (pr.closingIssuesReferences || []).some((c) => issues.some((i) => i.number === c.number && labelNames(i).includes("PendingReview"))), isDraft: pr.isDraft, author: pr.author?.login || "", headSha: pr.headRefOid || null, headBranch: pr.headRefName, baseBranch: pr.baseRefName, crossRepository: pr.isCrossRepository, reviewDecision: pr.reviewDecision, issue: issueFromBranch(config.branchPrefix, pr.headRefName), working: (pr.labels || []).some((l) => l.name === "Working"), manual: hasManualLabel(pr), checks: { statusCheckRollup: pr.statusCheckRollup || [], checkState: pr.checkState ?? null }, conflicting: pr.mergeable === "CONFLICTING" }))
    .filter((pr) => !pr.manual && !(pr.issue != null && manualIssues.has(pr.issue)))
    .filter((pr) => pr.issue || (pr.crossRepository === false && !pr.isDraft && !pr.working &&
      pr.reviewDecision !== "CHANGES_REQUESTED" && pr.headSha && pr.headBranch && pr.headBranch !== "main" &&
      pr.headBranch !== pr.baseBranch && pr.baseBranch && pr.baseBranch === (defaultBranch ??= gh.defaultBranch())))
    .map((pr) => {
      const items = gh.prItems(pr.number);
      // The head commit time matters only where `/approve` can apply: PRs a maintainer authored.
      const headAt = isMaintainer(pr.author, config.maintainers) ? gh.headAt(pr.number) : null;
      const phased = byTime(items).filter((i) => phaseOf(i.body));
      const { checks, ...rest } = pr;
      // Approved: the newest maintainer Approve or Request changes on the head is an Approve. This is the review rule of
      // approvalOf in engine/merge.mjs, which imports this module.
      const verdictAtHead = byTime(items).filter((i) => (i.approved || i.changes) && i.commit === pr.headSha && isMaintainer(i.login, config.maintainers)).at(-1);
      return { ...rest, signal: prSignal(items, { ...pr, headAt }, opts), phase: phased.length ? phaseOf(phased.at(-1).body) : null, verdict: verifiedFor(items, pr.headSha, config), approved: Boolean(verdictAtHead?.approved), ci: ciState(checks) };
    })
    // An outside PR a maintainer handed back (PendingReview, or approved) stays: its conflict or red checks wait on them.
    .filter((pr) => pr.issue || pr.signal?.action === "approve" || pr.handedBack || pr.approved);
  const prByIssue = new Map(prs.filter((p) => p.issue).map((p) => [p.issue, p]));
  const blocked = issues
    .filter((i) => labelNames(i).includes("Blocked") && !isManualIssue(i.number))
    .map((i) => {
      const items = gh.issueItems(i.number);
      return { number: i.number, title: i.title, breakdown: Object.keys(filedChildren(i.body)).length > 0, pr: prByIssue.get(i.number)?.number ?? null, signal: resumeSignal(items, opts), reply: blockedReply(items, opts), buried: isBuried(items, opts) };
    });
  const parked = parkedWork(issues);
  const pending = issues.filter((i) => labelNames(i).includes("Ready") && !isManualIssue(i.number) && !isEpic(i) && !parked.has(i.number) && !prByIssue.has(i.number));
  const queue = queueOrder(pending, { open, dependsPattern: config.dependsPattern, catalog: config.labels });
  const ready = queue.ready.map((r) => r.issue);
  const ranks = new Map(queue.ready.map((r) => [r.issue.number, { rank: r.rank, why: r.why }]));
  const waiting = queue.waiting.map((w) => w.issue.number);
  const waitingOn = queue.waiting.map((w) => ({ number: w.issue.number, on: w.on }));
  const unanswered = withUnanswered
    ? issues
        .filter((i) => !isManualIssue(i.number))
        .map((i) => ({ i, items: gh.issueItems(i.number) }))
        .filter(({ items }) => isUnanswered(items, opts))
        .map(({ i, items }) => ({ number: i.number, title: i.title, at: byTime(items).at(-1).at }))
    : [];
  const linked = new Set(rawPrs.map((p) => issueFromBranch(config.branchPrefix, p.headRefName)).filter(Boolean));
  const backlogExcluded = (config.issueTypes?.length ? backlogTypeExclusions(issues, { open, skip: new Set(deferredIssues(config.root, { issues })), linked, parked, dependsPattern: config.dependsPattern, catalog: config.labels, issueTypes: config.issueTypes, exclude: config.dispatch.backlog.exclude, trust: config, labeler: () => null }) : [])
    .map((e) => ({ number: e.issue.number, title: e.issue.title, priority: e.priority, reason: e.reason, type: e.type, remedy: e.remedy, detail: typeReasonText({ reason: e.reason, type: e.type }, config.issueTypes) }));
  return { prs, blocked, ready, ranks, waiting, waitingOn, open, unanswered, backlogExcluded, epics: epicsOf(issues) };
}

// The open epics with their items, from the bodies and labels the open list already carries (no read). An item that is
// not open counts as closed, as the tracker sweep ticks it. A split item shows how many of its own children are closed.
const checklist = (body) => [...String(body || "").matchAll(/^\s*[-*] \[([ xX])\] #(\d+)\b\s*(.*?)\s*<!-- apm:child \S+ -->/gm)].map((m) => ({ number: Number(m[2]), title: m[3], ticked: m[1] !== " " }));
// A parked epic (Epic:Parked, parked.mjs) names `parkedIssues`: its open items and their open split children, the work
// that takes no new start until the label is removed.
export function epicsOf(issues) {
  const byNumber = new Map(issues.map((i) => [i.number, i]));
  const parked = parkedWork(issues);
  return issues.filter(isEpic).map((epic) => {
    const items = checklist(epic.body).map((line) => {
      const item = byNumber.get(line.number);
      if (!item) return { number: line.number, title: line.title, state: "closed", breakdown: null };
      const kids = checklist(item.body);
      return { number: item.number, title: item.title, state: labelNames(item).find((n) => STATES.includes(n)) ?? "open", breakdown: kids.length ? { done: kids.filter((k) => k.ticked).length, total: kids.length } : null };
    });
    const parkedIssues = [...parked].filter(([, e]) => e === epic.number).map(([n]) => ({ number: n, title: byNumber.get(n)?.title ?? "" }));
    return { number: epic.number, title: epic.title, done: items.filter((i) => i.state === "closed").length, total: items.length, items, parked: labelNames(epic).includes(PARKED_LABEL), parkedIssues };
  });
}

// The For you classifier's input for the scanned PRs (shared/for-you.mjs): the same placement facts the board passes.
const forYouPrsOf = (prs) => prs.map((p) => ({
  pr: p.number,
  title: p.title ?? null,
  headSha: p.headSha ?? null,
  isDraft: Boolean(p.isDraft),
  phase: p.phase ?? null,
  checks: p.ci ?? "none",
  conflicting: Boolean(p.conflicting),
  verdict: p.verdict ?? "none",
  approved: Boolean(p.approved),
  issues: p.issue != null ? [p.issue] : [],
}));

// The supervisor's summary: what needs whom. "Your review" is the PR items of the For you model's Needs you
// (classifyForYou, shared with the board's `apm.for-you`), for the scanned PRs with no signal that are not labeled
// Working, in scan order. queue: the merge queue record (engine/merge-queue.mjs); runs, queued, bindings and reviews: the
// engine's live work on the PRs. A merge hold of a PR that the scan left out (Manual, filtered) stays out.
// decisions: the open decision cards (engine/decisions.mjs). An issue that waits on one is listed under it, not as a
// revise signal, Blocked or Unanswered: the card is the question, and answering it moves the work on. Left out (the
// engine's own signal scan), the output is what it was before.
// waits: the bindings that carry a wait (engine/waits.mjs): like paused work, listed apart, never Blocked.
export function summarize(s, { queue = null, runs = [], queued = [], bindings = [], reviews = null, paused = [], decisions = [], waits = [], supervisorMode = "autopilot", engineAlerts = null } = {}) {
  const pausedIssues = new Set([...paused, ...waits].map((p) => p.issue));
  const waiting = new Set(decisions.map((d) => d.ref?.issue).filter(Boolean));
  const cards = decisions.map((d) => ({ id: d.id, kind: d.kind, issue: d.ref?.issue ?? null, pr: d.ref?.pr ?? null, question: d.question, role: d.context?.role ?? null, maintainerOnly: Boolean(d.maintainerOnly) }));
  const forYou = classifyForYou({ prs: forYouPrsOf(s.prs), mergeQueue: queue, runs, queued, bindings, reviews });
  const yours = new Set(forYou.needsYou.items.filter((i) => i.category === "pr").map((i) => i.pr));
  const toAct = [
    ...s.prs.filter((p) => p.signal).map((p) => ({ kind: "pr", number: p.number, issue: p.issue, signal: p.signal.action, at: p.signal.at })),
    ...s.blocked.filter((b) => (b.signal || b.reply) && !waiting.has(b.number)).map((b) => ({ kind: "issue", number: b.number, issue: b.number, signal: b.signal?.action || "unblock", at: b.signal?.at || b.reply })),
  ];
  return {
    toAct,
    awaitingReview: s.prs.filter((p) => !p.signal && !p.working && yours.has(p.number)).map((p) => ({ number: p.number, issue: p.issue, title: p.title, draft: p.isDraft })),
    // Paused work is Blocked on GitHub, but it waits for a resume, not an answer: listed apart.
    // A split parent (task breakdown) waits on its children; a reply or signal on it still goes to toAct.
    blocked: s.blocked.filter((b) => !b.signal && !b.reply && !b.breakdown && !pausedIssues.has(b.number) && !waiting.has(b.number)).map((b) => ({ number: b.number, title: b.title, buried: b.buried })),
    pausedWork: paused,
    waitingOn: waits.flatMap((w) => { const sub = subscriptionOf(w.wait); return sub ? [{ role: w.role ?? "implementer", issue: w.issue ?? null, pr: w.pr ?? null, signal: sub.signal, target: sub.target, why: sub.why ?? "" }] : []; }),
    unanswered: s.unanswered.filter((u) => !waiting.has(u.number)),
    decisions: cards,
    supervisorMode,
    // Engine health alerts (engineAlerts in engine/tick.mjs); only a caller that read engine.json passes them.
    ...(engineAlerts ? { engine: { alerts: engineAlerts } } : {}),
    readyQueue: s.ready.length,
    nextUp: s.ready.slice(0, 5).map((i) => ({ number: i.number, title: i.title, labels: labelNames(i), ...(s.ranks?.get(i.number) ?? {}) })),
    dependencyWait: s.waiting,
    dependencyWaitOn: s.waitingOn ?? s.waiting.map((number) => ({ number, on: [] })),
    backlogExcluded: s.backlogExcluded ?? [],
    epics: s.epics ?? [],
  };
}

export const needsUser = (sum) => sum.awaitingReview.length > 0 || sum.blocked.length > 0 || sum.unanswered.length > 0 || Boolean(sum.decisions?.some((d) => d.maintainerOnly));

export function formatSummary(sum) {
  const list = (xs, f) => (xs.length ? xs.map(f).join(", ") : "none");
  const lines = [
    `To act       ${list(sum.toAct, (x) => `${x.kind === "pr" ? "PR" : "issue"} #${x.number} ${x.signal}`)}`,
    `Your review  ${list(sum.awaitingReview, (p) => `PR #${p.number}${p.draft ? " (draft)" : ""}`)}`,
    `Blocked      ${list(sum.blocked, (b) => `issue #${b.number}${b.buried ? " (reply may be buried, reread the comments)" : ""}`)}`,
  ];
  // Right after To act, so the first lines (the notification preview) name what waits on a decision. One line each:
  // a report's question may span lines.
  if (sum.decisions?.length) lines.splice(1, 0, `Decisions    ${list(sum.decisions, (d) => `${d.issue ? `issue #${d.issue}` : d.pr ? `PR #${d.pr}` : "-"} ${d.id} (${[d.kind, d.role].filter(Boolean).join(", ")}): ${String(d.question).replace(/\s+/g, " ").trim()}`)}`);
  if (sum.supervisorMode === "idle") lines.push("Supervisor   idle: decisions wait for you");
  else if (sum.supervisorMode === "copilot") lines.push("Supervisor   copilot: recommends only");
  if (sum.pausedWork?.length) lines.push(`Paused work  ${list(sum.pausedWork, (p) => `issue #${p.issue}${p.pr ? ` (PR #${p.pr})` : ""} by ${p.by} at ${String(p.at).slice(0, 16)}: ${p.reason}${p.waitFor?.length ? ` (resumes when ${p.waitFor.map((n) => `#${n}`).join(", ")} ${p.waitFor.length === 1 ? "completes" : "complete"})` : ""}`)}`);
  if (sum.waitingOn?.length) lines.push(`Waiting on   ${list(sum.waitingOn, (w) => `${w.role && w.role !== "implementer" ? `${w.role} of ` : ""}${w.role === "implementer" || !w.pr ? `issue #${w.issue}` : `PR #${w.pr}`} (waiting on ${subscriptionText(w)})`)}`);
  if (sum.unanswered.length) lines.push(`Unanswered  ${list(sum.unanswered, (u) => `issue #${u.number} (${u.at.slice(0, 16)})`)}`);
  if (sum.engine?.alerts.length) lines.push(`Engine       ${sum.engine.alerts.map((a) => a.text).join(" · ")}`);
  lines.push(`Ready        ${sum.readyQueue}${sum.nextUp[0] ? ` (next: issue #${sum.nextUp[0].number} ${sum.nextUp[0].title})` : ""}`);
  for (const n of sum.nextUp) if (n.rank) lines.push(`  ${n.rank}. #${n.number} ${n.why}`);
  if (sum.backlogExcluded?.length) lines.push(`Backlog excluded  ${sum.backlogExcluded.map((e) => `#${e.number} (${e.priority}): ${e.detail ?? e.reason}; ${e.remedy}`).join(", ")}`);
  if (sum.dependencyWait.length) lines.push(`Waiting on dependencies  ${(sum.dependencyWaitOn ?? sum.dependencyWait.map((number) => ({ number, on: [] }))).map((w) => `#${w.number}${w.on.length ? ` (waiting on ${w.on.map((n) => `#${n}`).join(", ")})` : ""}`).join(", ")}`);
  // Last, so the notification preview stays what it was.
  for (const e of sum.epics ?? []) {
    lines.push(`Epics        #${e.number} ${e.title} ${e.done}/${e.total} items${e.parked ? ` (parked: no new work on ${e.parkedIssues?.length ? e.parkedIssues.map((p) => `#${p.number}`).join(", ") : "its open items"})` : ""}`);
    for (const it of e.items) lines.push(`  #${it.number} ${it.title}: ${it.state}${it.breakdown ? `, ${it.breakdown.done}/${it.breakdown.total} children` : ""}`);
  }
  return lines.join("\n");
}

// Every signal GitHub shows now, keyed as `number:signal` or `number:comment@time` (the engine's GitHub signal keys,
// workflow/spec/engine.md); the text names the key to ack.
export const signalKeys = (sum) =>
  [
    ...sum.toAct.map((x) => ({ key: `${x.number}:${x.signal}`, text: `${x.kind === "pr" ? "PR" : "issue"} #${x.number} ${x.signal}` })),
    ...sum.unanswered.map((u) => ({ key: `${u.number}:comment@${u.at}`, text: `issue #${u.number} unanswered maintainer comment` })),
  ].map((s) => ({ ...s, text: `${s.text} (ack ${s.key})` }));
