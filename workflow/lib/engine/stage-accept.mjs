// A stage of a multi-stage issue merged outside APM's closing path (a PR with `Refs #n`, not `Closes #n`, on a branch
// outside branchPrefix) and the issue waits in PendingReview with no PR and nothing running: nobody acts on it. The
// engine opens one maintainer-only ask card per (issue, merged PR) with accept (next stage), wait and close; asks.mjs
// carries the answer out (spec: workflow/spec/states.md section 1.2, workflow/spec/merge.md).
import { sameName } from "../../../shared/helpers.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { hasManualLabel, issueFromBranch, marker, STATES } from "../protocol.mjs";
import { allDecisions, dismissDecisions, markApplied, markStep, openDecisions, readDecision, requestDecision } from "./decisions.mjs";
import { readBinding } from "./implementers.mjs";
import { runtimeGates } from "./admit.mjs";
import { workFacts } from "./blocked.mjs";
import { filedChildren } from "./publisher.mjs";
import { readStalls } from "./stalls.mjs";
import { engineState } from "./state/index.mjs";
import { mergerOf, retireBinding } from "./merge.mjs";
import { closeFinishedTracker } from "./trackers.mjs";

export const STAGE_ROLE = "stage";
export const stageKey = (issue, pr) => `ask:stage:issue-${issue}:pr-${pr}`;
export const isStageCard = (d) => d.kind === "ask" && d.context?.role === STAGE_ROLE;
export const READ_AFTER_MS = 10 * 60 * 1000;
export const WAIT_MS = 7 * 24 * 60 * 60 * 1000;

const SEEN = "stage-seen";

// Whether a PR's title or body refers to the issue without closing it: `Refs #n`, `References #n`, `Part of #n`,
// `Follow-up to #n` in either, or `(#n)` in the title.
export function refersTo(text, n, { title = "" } = {}) {
  const num = String(n);
  const ref = new RegExp(`\\b(?:refs?|references?|part of|follow[- ]?up to)\\s*:?\\s+(?:#\\d+\\s*(?:,|and|&)\\s*)*#${num}\\b`, "i");
  return ref.test(`${title}\n${text ?? ""}`) || new RegExp(`\\(#${num}\\)`).test(title);
}

// The open issues that can be waiting on a stage: PendingReview, not Manual, held, paused or a split parent; no open PR
// that links or refers to them; nothing running, queued or stalled; no other open decision. The own stage card does not count.
export function stageCandidates(engine, snap) {
  const gates = runtimeGates(engine.store ?? null);
  const held = new Set(gates.held.flatMap((h) => [h.issue, h.pr]).filter(Boolean));
  const { live } = workFacts({ dir: engine.dir, state: engine.state });
  const stalls = readStalls(engine.state);
  const decisions = [...openDecisions(engineState(engine)), ...allDecisions(engineState(engine)).filter((d) => d.status === "answered")].filter((d) => !isStageCard(d));
  const prefix = engine.config?.branchPrefix;
  return (snap.issues || []).filter((i) => {
    if (!labelNames(i).includes("PendingReview") || hasManualLabel(i) || held.has(i.number)) return false;
    if (Object.keys(filedChildren(i.body)).length) return false;
    const pr = (snap.prs || []).find((p) => prefix && issueFromBranch(prefix, p.headRefName) === i.number)?.number ?? null;
    const prs = (snap.prs || []).filter((p) => (prefix && issueFromBranch(prefix, p.headRefName) === i.number) || (p.closes || []).includes(i.number) || refersTo(p.body, i.number, { title: p.title }));
    if (prs.length) return false;
    const mine = (x) => x?.issue === i.number || (pr != null && x?.pr === pr);
    return !live(i.number, pr) && !stalls.some(mine) && !decisions.some((d) => mine(d.ref ?? {}));
  });
}

const QUERY = (owner, name, n) => `query { repository(owner: "${owner}", name: "${name}") { issue(number: ${n}) { timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], last: 30) { nodes { ... on CrossReferencedEvent { source { __typename ... on PullRequest { number title body state merged mergedAt repository { nameWithOwner } } } } } } } } }`;

// The newest merged PR of this repository that refers to the issue, or null. One GraphQL call.
export function mergedStagePr(gh, repo, n) {
  const [owner, name] = String(repo).split("/");
  if (!/^[\w.-]+$/.test(owner ?? "") || !/^[\w.-]+$/.test(name ?? "")) return null;
  const res = gh.json("api", "graphql", "-f", `query=${QUERY(owner, name, n)}`);
  const nodes = res?.data?.repository?.issue?.timelineItems?.nodes ?? [];
  const hits = nodes.map((x) => x?.source).filter((s) => s?.__typename === "PullRequest" && s.merged && sameName(s.repository?.nameWithOwner, String(repo)) && refersTo(s.body, n, { title: s.title }));
  hits.sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt)));
  return hits[0] ? { number: hits[0].number, title: hits[0].title ?? null } : null;
}

// A card for this (issue, PR) is not asked again: it is open or answered, or answered accept/close, or `wait` within 7 days.
function settled(all, key, now) {
  return all.filter((d) => d.key === key).some((d) => {
    if (["open", "answered"].includes(d.status)) return true;
    if (d.status !== "applied") return false;
    if (d.answer?.applied?.what === "rejected-unauthorized") return false;
    if (d.answer?.option !== "wait") return true;
    return now - Date.parse(d.answer?.applied?.at ?? d.answer?.at ?? "") < WAIT_MS;
  });
}

// The step: dismisses the cards whose situation is gone, then opens the missing ones. Reads GitHub only for an issue that
// was a candidate in the previous tick too, and at most once per READ_AFTER_MS for it. Returns the ids opened.
export async function stageAcceptStep(engine, snap, { rateLimited = false, now = engine.now() } = {}) {
  if (engine.dryRun || !snap) return [];
  const st = engineState(engine);
  const cands = stageCandidates(engine, snap);
  const nums = new Set(cands.map((i) => i.number));
  dismissDecisions(st, (d) => isStageCard(d) && !nums.has(d.ref?.issue), "the issue is no longer waiting for a stage", now);
  const doc = st.doc(SEEN);
  const prev = doc.get({ v: 1, issues: [], reads: {} });
  const reads = Object.fromEntries(Object.entries(prev.reads ?? {}).filter(([n]) => nums.has(Number(n))));
  const seen = new Set(prev.issues ?? []);
  const opened = [];
  try {
    if (!rateLimited && engine.mergeGh) {
      let gh = null;
      for (const i of cands) {
        if (!seen.has(i.number)) continue;
        const r = reads[i.number];
        if (r && now - Date.parse(r.at) < READ_AFTER_MS) continue;
        let pr = null;
        try {
          gh ??= await mergerOf(engine);
          pr = mergedStagePr(gh, engine.repo, i.number);
        } catch {
          continue; // not read: tried again later
        }
        reads[i.number] = { at: new Date(now).toISOString(), pr: pr?.number ?? null };
        if (!pr || settled(allDecisions(st), stageKey(i.number, pr.number), now)) continue;
        const prDisplay = `PR #${pr.number}${pr.title ? ` "${pr.title}"` : ""}`;
        const issueDisplay = `#${i.number}${i.title ? ` "${i.title}"` : ""}`;
        const { decision, created } = requestDecision(st, {
          kind: "ask", key: stageKey(i.number, pr.number), target: `issue-${i.number}`, ref: { issue: i.number, pr: null }, maintainerOnly: true,
          title: i.title ?? null,
          question: `${prDisplay} merged for ${issueDisplay}, but the issue is still in PendingReview with no PR and nothing running. Is the stage accepted?`,
          questionMsg: { key: "kit.decision.stageAccept.question", vars: { pr: prDisplay, issue: issueDisplay } },
          options: [
            { id: "accept", label: "Accept, start the next stage", labelMsg: { key: "kit.decision.stageAccept.accept.label" }, effect: `moves #${i.number} to Ready; a planner plans the next stage`, effectMsg: { key: "kit.decision.stageAccept.accept.effect", vars: { issue: i.number } } },
            { id: "wait", label: "Keep waiting", labelMsg: { key: "kit.decision.stageAccept.wait.label" }, effect: `nothing changes; APM asks again in 7 days if #${i.number} still waits`, effectMsg: { key: "kit.decision.stageAccept.wait.effect", vars: { issue: i.number } } },
            { id: "close", label: "Close the issue", labelMsg: { key: "kit.decision.stageAccept.close.label" }, effect: `closes #${i.number} as completed`, effectMsg: { key: "kit.decision.stageAccept.close.effect", vars: { issue: i.number } } },
          ],
          context: { role: STAGE_ROLE, stage: true, issue: i.number, mergedPr: pr.number },
        }, now);
        if (created) opened.push(decision.id);
      }
    }
  } finally {
    doc.set({ v: 1, issues: [...nums], reads });
  }
  return opened;
}

// Carries out an answered stage card, each step recorded so a retry repeats none. The issue is touched only while it is
// still open in PendingReview and still waiting on the stage (stageCandidates: no PR, job or run appeared since the card
// opened); otherwise the answer is recorded and nothing changes. accept first retires an idle implementer binding, so
// its "continue" turn never resumes the old plan; the planner then plans the next stage.
export async function applyStageAnswer(engine, snap, gh, d, o, now) {
  const st = engineState(engine);
  const issue = d.context.issue;
  const done = new Set(d.answer.steps ?? []);
  const by = d.answer.by || "the maintainer";
  const note = d.answer.note ? `\n\n> ${String(d.answer.note).trim().replace(/\n/g, "\n> ")}` : "";
  if (!done.has("comment")) {
    if (!snap) return;
    const live = o.id === "wait" ? null : gh.json("api", `repos/{owner}/{repo}/issues/${issue}`);
    const go = !done.has("skipped") && (o.id === "wait" || (live?.state === "open" && (live.labels || []).some((l) => (l.name ?? l) === "PendingReview") && stageCandidates(engine, snap).some((i) => i.number === issue)));
    if (!go && !done.has("skipped")) markStep(st, d.id, "skipped", now);
    const text = go
      ? `${marker("decision")}\n${o.id === "accept" ? `${marker("stage-accepted")}\n` : ""}Maintainer decision ${d.id} (by ${by}): ${o.label} — ${o.effect}.${note}\n`
      : `${marker("decision")}\nMaintainer decision ${d.id} (by ${by}): ${o.label}. Nothing changed: #${issue} is no longer waiting on a merged stage.${note}\n`;
    // A comment posted before a crash is found again, never posted twice.
    if (!gh.issueItems(issue).some((c) => (c.body || "").includes(`Maintainer decision ${d.id} `) && /^\s*<!--\s*apm:decision\s*-->/.test(c.body || ""))) gh.comment(issue, text);
    markStep(st, d.id, "comment", now);
  }
  const steps = new Set(readDecision(st, d.id)?.answer?.steps ?? []);
  if (steps.has("skipped")) return void markApplied(st, d.id, "stale", now);
  if (o.id === "accept") {
    if (!steps.has("retire")) {
      await retireBinding(engine, issue, null, `stage accepted (decision ${d.id})`);
      // A binding that cannot be retired here would resume the old plan: try again next tick, change nothing.
      if (readBinding(engine.state, issue)) throw new Error(`the implementer binding of #${issue} could not be retired`);
      markStep(st, d.id, "retire", now);
    }
    if (!steps.has("state")) {
      gh.setState(issue, STATES, "Ready"); // lifecycle: stage-accept
      markStep(st, d.id, "state", now);
    }
  } else if (o.id === "close") {
    if (!steps.has("close")) {
      if (gh.json("api", `repos/{owner}/{repo}/issues/${issue}`)?.state === "open") gh.gh("issue", "close", String(issue), "--reason", "completed");
      markStep(st, d.id, "close", now);
    }
    if (!steps.has("state")) {
      gh.setState(issue, STATES, null); // lifecycle: stage-close
      closeFinishedTracker(gh, issue);
      markStep(st, d.id, "state", now);
    }
  }
  markApplied(st, d.id, o.id, now);
}
