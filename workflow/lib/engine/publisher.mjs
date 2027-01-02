// The publisher: puts a reported run's report on GitHub with the bot identity.
// Workers never post their own reports. For each `reported` run the engine's publish step calls publish(run), which:
//   1. validates the report against the envelope (workflow/spec/report.schema.json, generated from report.mjs);
//   2. replaces the agent's block with the validated report plus the run id (a lenient block without `v` or `next` is
//      posted complete, so every strict reader parses it), checks the comment parses strictly, and posts the
//      `<!-- apm:report -->` comment on the PR (or the issue without one), unless a trusted report comment naming this
//      run is already there: a re-run never posts twice;
//   3. for a verifier report on a PR, syncs the verdict label for the PR's head (verdict.mjs);
//   2b. for a planner's `planned` report, posts it as the issue's plan comment (both the report and the plan marker
//      lead; plan.mjs) and gives the issue the plan's Size label when it has none; an issue the planner had blocked on
//      a question goes back to Ready (the maintainer answered it, and the plan is the answer's result);
//   2c. for a planner's split (a plan of the largest size), files the children the plan names (fileChildren): in the
//      parent's state (Ready or Backlog: the maintainer approved the parent, so its split is approved too), with
//      their Size, the parent's Priority/Area labels, `Depends on #<n>` lines and GitHub's native sub-issue and
//      "blocked by" relations (admission reads the native ones first and keeps the order), and
//      writes the parent's tracker checklist, then moves the parent to Blocked (task breakdown, blockBreakdown). A
//      failure while filing leaves the parent in its state. Re-publishing files no child twice;
//   3b. for an implementer or planner report of `needs-user` or `failed`, moves its open issue to Blocked
//      (states.md section 5) unless it is there already: a worker that stopped before claiming the issue left it in
//      Ready, where the engine would start it again and again;
//   3c. for an implementer's `awaiting-approval` or `design-review` report, the comment carries the phase marker
//      (comment-body.mjs) and, once posted, the issue and the PR that are still Working move to PendingReview or
//      DesignReview: the label never shows before the marker that makes later maintainer input count;
//   4. archives the agent when the role's policy says so (ARCHIVE), and then removes its outbox folder.
// The engine then records `published`. Every GitHub write goes through the injected gh layer (github.mjs shape:
// issueItems, comment, json, gh, list); tests pass a fake.
import { firstLine } from "../../../shared/helpers.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { labelNames, rawLabelNames } from "../../../shared/queue-order.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { makeGh } from "../github.mjs";
import { token as appToken } from "../identity.mjs";
import { extractReport, trustedReport, validateReport } from "../report.mjs";
import { repoSlug } from "../state.mjs";
import { STATES, hasManualLabel } from "../protocol.mjs";
import { runtimeGates } from "./admit.mjs";
import { readBinding } from "./implementers.mjs";
import { readQueue } from "./store.mjs";
import { syncVerdict } from "../verdict.mjs";
import { engineState } from "./state/index.mjs";
import { SNAPSHOT_MAX_AGE_MS, snapshotAge } from "./snapshot.mjs";
import { hasHandle, transition, updateRun } from "./runs.mjs";
import { livePrHead, reconcileVerifierHead, recordPublishReconciliation, removeOutbox, sanitizeReask } from "./delivery.mjs";
import { deliverMessage, messageId, readyToSend } from "./recovery.mjs";
import { issueSize, isSplit, sizeLabel, sizesOf, extractPlan, planOptions } from "../plan.mjs";
import { COMMENT_MAX, commentBody } from "./comment-body.mjs";
import { assertPublicText } from "../../../server/github-privacy.mjs";
import { stopAgent } from "./stop.mjs";
import { fileChildren, filedChildren } from "../children.mjs";
import { openPrForIssue } from "./link.mjs";

// The states that approve an issue as work: a split's children are filed in the parent's.
const APPROVED = ["Ready", "Backlog"];
// The child filer lives in ../children.mjs (shared with `apm-flow request file`); its importers keep this path.
export { filedChildren };

// Moves a split parent to Blocked with the reason `task breakdown`: the engine's blocker comment first (once), then the
// label, so a failure between the two leaves the parent in its state and a re-publish retries.
export const BREAKDOWN_REASON = "task breakdown";
function blockBreakdown(g, issue) {
  const posted = g.issueItems(issue).some((c) => /<!--\s*apm:engine-blocked\s*-->/.test(c.body || "") && c.body.includes(BREAKDOWN_REASON));
  if (!posted) {
    g.comment(issue, `<!-- apm:blocked -->\n<!-- apm:engine-blocked -->\n**Reason**\n\nThis issue was split into child issues (${BREAKDOWN_REASON}): it waits as their tracker. The APM engine closes it when every child is closed.\n\n**Needed**\n\nNothing: the children carry the work.\n`);
  }
  g.setState(issue, STATES, "Blocked"); // lifecycle: planner-split-block
}

// When the agent is archived after its report is published: always for the read-only and one-shot roles; never for the
// implementer, whose session stays bound to the issue until it is merged or closed (implementers.mjs); for the others
// unless the report hands a question or a failure to someone (the maintainer may want to look at the agent).
export const ARCHIVE = { verifier: "always", reviewer: "always", implementer: "never", planner: "done", setup: "done", "follow-up": "always" };
export const archiveAfterPublish = (role, status) => (ARCHIVE[role] === "always" ? true : ARCHIVE[role] === "done" ? !["needs-user", "failed"].includes(status) : false);

// Kept here for existing importers.
export { COMMENT_MAX, commentBody };

// Where a run's report goes: the PR when there is one, else the issue; null for a run with neither (setup).
export const targetOf = (run) => run.ref?.pr ?? run.result?.pr ?? run.ref?.issue ?? run.result?.issue ?? null;

// The gh layer with the bot identity: with `identity: app`, gh runs with the App's installation token in GH_TOKEN;
// otherwise it is the person's own gh login.
export async function botGh(config, root = config.root, { token = appToken, make = makeGh, env = process.env } = {}) {
  if (config.identity !== "app") return make(root);
  return make(root, { env: { ...env, GH_TOKEN: await token(repoSlug(root)) } });
}

// The open PRs, for the handover lookup: the gh layer's list, or `gh pr list` when the layer has none.
const openPrsOf = (g) => (typeof g.openPrs === "function" ? g.openPrs() : g.json("pr", "list", "--state", "open", "--limit", "200", "--json", "number,headRefName,isCrossRepository,isDraft,closingIssuesReferences")) || [];

// The html_url in what `gh api -X POST .../comments` printed; null when it printed something else.
function commentUrl(out) {
  try {
    return JSON.parse(out)?.html_url ?? null;
  } catch {
    return null;
  }
}

// publisher({ config, gh, backends }) -> async (run) -> { published: true, target, comment, verdict, archived }.
// gh: the gh layer, or an async function returning it (resolved once, on the first report).
export function makePublisher({ config, gh, backends = {}, store = null }) {
  let ghP = null;
  const ghOf = () => (ghP ??= Promise.resolve(typeof gh === "function" ? gh() : gh));
  // `snap`: the tick's snapshot (optional). A fresh one answers the open-PR lookups; a miss reads GitHub.
  // `pending(issue, pr)`: true while feedback waits in the issue's binding or a job is queued for it (the handover's own
  // run and turn do not count). Without it, nothing is pending.
  return async function publish(run, { snap = null, pending = () => false } = {}) {
    const report = run.result;
    const errors = validateReport(report);
    if (errors.length) throw new Error(`run ${run.run}: invalid report: ${errors.join("; ")}`);
    const body = commentBody(run.delivery?.text || "", { ...report, run: run.run });
    assertPublicText(body);
    const strict = extractReport(body);
    if (strict.errors.length) throw new Error(`run ${run.run}: the comment would not parse: ${strict.errors.join("; ")}`);
    const planned = run.role === "planner" && report.status === "planned" ? extractPlan(body, planOptions(config, { issueType: run.issueType })) : null;
    if (planned && !planned.plan) throw new Error(`run ${run.run}: invalid plan: ${planned.errors.join("; ")}`);
    let target = targetOf(run);
    const out = { published: true, target, comment: null, verdict: null, archived: false };
    if (target) {
      const g = await ghOf();
      // Fresh: no older than the limit, and read (its fetch began) after the run reported. An earlier snapshot may predate a PR the agent
      // opened or closed, or a draft change, while it worked: GitHub answers then.
      const reportedAt = Date.parse(run.times?.reported ?? "");
      const fresh = snap && snapshotAge(snap) <= SNAPSHOT_MAX_AGE_MS && Date.parse(snap.at) - (snap.tookMs ?? 0) >= reportedAt ? snap : null;
      const snapPr = (n) => (fresh?.prs || []).find((p) => p.number === n) ?? null;
      // One issues/<n> read per issue in this pass. `known(n)` is the opts of a setState on n: the labels just read, so
      // setState skips its own read; it drops the entry, since the write makes the read stale.
      const reads = new Map();
      const issueOf = (n) => {
        if (!reads.has(n)) reads.set(n, g.json("api", `repos/{owner}/{repo}/issues/${n}`));
        return reads.get(n);
      };
      const known = (n) => {
        const live = reads.get(n);
        reads.delete(n);
        return live ? { have: rawLabelNames(live) } : {};
      };
      let pr = run.ref?.pr ?? report.pr;
      // A handover with no PR on the run or in the report (the first turn starts with none): the open PR of the issue
      // takes the marked comment and the label, so the board's Accept and the `design-ok` signal find them. A gh
      // failure throws and the next tick retries; "no PR" is only an empty list.
      const handoverIssue = run.ref?.issue ?? report.issue;
      let missingPr = false;
      if (!pr && run.role === "implementer" && handoverIssue && ["awaiting-approval", "design-review"].includes(report.status)) {
        const preferDraft = report.status === "design-review" ? true : null;
        // A fresh snapshot may predate a PR the agent opened this turn: a miss reads GitHub.
        const found = openPrForIssue(fresh?.prs, handoverIssue, config, { preferDraft }) ?? openPrForIssue(openPrsOf(g), handoverIssue, config, { preferDraft });
        if (found) {
          pr = found.number;
          target = pr;
          out.target = pr;
          out.pr = pr;
        } else {
          missingPr = report.status === "design-review";
        }
      }
      let suppressed = false;
      if (run.role === "verifier" && report.status === "pass" && pr) {
        const live = livePrHead(g, pr);
        const rec = reconcileVerifierHead(run, {
          liveHead: live.ok ? live.head : null,
          liveError: !live.ok && !live.missing ? live.error : null,
        });
        out.reconciliation = rec;
        if (rec.status === "mismatch") {
          suppressed = true;
          out.comment = "suppressed-mismatch";
          try {
            const v = syncVerdict(g, config, pr);
            out.verdict = v ? v.label : null;
          } catch (e) {
            out.verdictError = firstLine(e?.stderr || e?.message || e);
          }
        }
      }
      if (!suppressed) {
        const posted = g.issueItems(target).find((i) => trustedReport(i, config) && extractReport(i.body, { lenient: true }).report?.run === run.run);
        // Before the comment (so no snapshot sees the new plan with the old label), and only while this run's comment is
        // not posted: a label set after the plan must make it stale, not be overwritten on a retry. The label that is not
        // the plan's size must be exactly the one the planner started with; a label added during planning stays (the plan
        // is then stale and a new one is asked for), and a half-done replacement is finished. A failed read or write
        // leaves publish with nothing posted; the next tick retries.
        const plannedIssue = run.ref?.issue ?? report.issue;
        if (!posted && planned && plannedIssue && run.sizeAtStart != null && (config.labels || []).some((l) => l.group === "size")) {
          const live = issueOf(plannedIssue);
          const label = sizeLabel(planned.plan.size, sizesOf(config));
          const others = labelNames(live).filter((n) => sizesOf(config).includes(n) && n !== label);
          if (live?.state === "open" && label && others.length === 1 && others[0] === run.sizeAtStart) {
            g.setState(plannedIssue, sizesOf(config), label, known(plannedIssue));
            out.size = label;
          }
        }
        // The link a stalled card points at: the comment already there, or the one just posted.
        out.commentUrl = posted ? posted.url ?? null : commentUrl(g.comment(target, body));
        out.comment = posted ? "already posted" : "posted";
        const issue = run.ref?.issue ?? report.issue;
        // After the marked comment, so a maintainer who sees the new label has a comment whose marker is older than
        // theirs. Only a state that is still Working moves: a retry, or a worker that already moved it, changes nothing.
        const handover = run.role === "implementer" ? { "awaiting-approval": "PendingReview", "design-review": "DesignReview" }[report.status] : null;
        if (handover && missingPr) {
          // The draft cannot be accepted from a comment on the issue: the issue stays Working, and the engine stalls the
          // binding on this error (tick.mjs), so the board shows a card instead of a silent success.
          out.missingPr = true;
          out.stateError = `no open PR found for #${issue}: the design-review comment is on the issue, so the draft cannot be accepted`;
        } else if (handover) {
          try {
            // An awaiting-approval handover also moves a DesignReview target when the PR is no longer a draft: the
            // design was accepted (Ready for review) and nothing else moves it on.
            // The draft state is read only when a target holds DesignReview. A snapshot that says "not a draft" answers
            // it; one that says "draft" may predate the maintainer's Ready for review, so GitHub is asked.
            let accepted = null;
            const draftAccepted = () => {
              if (accepted !== null) return accepted;
              accepted = false;
              if (handover === "PendingReview" && pr) {
                if (snapPr(pr)?.isDraft === false) accepted = true;
                else {
                  try {
                    accepted = g.json("pr", "view", String(pr), "--json", "isDraft")?.isDraft === false;
                  } catch (e) {
                    ignore("without the draft state, only a Working target moves", e);
                  }
                }
              }
              return accepted;
            };
            // labelNames reads an old state name as the new one; known() keeps the name on GitHub so setState removes it.
            const hasLabel = (n, name) => labelNames(issueOf(n)).includes(name);
            const working = (n) => hasLabel(n, "Working") || (hasLabel(n, "DesignReview") && draftAccepted());
            if (issue && working(issue)) {
              g.setState(issue, STATES, handover, known(issue)); // lifecycle: publish-handover
              out.state = handover;
            }
            // A PR with no state label (the implementer skipped `pr-label Working`) takes the handover state when its
            // draft state matches the handover. Manual and a runtime hold leave it as it is; a mismatch names the reason
            // in stateError, and the tick check (handover-sync.mjs) then records the drift.
            const unlabeled = (n) => {
              const item = issueOf(n);
              if (!item || item.state === "closed" || labelNames(item).some((l) => STATES.includes(l)) || hasManualLabel(item)) return false;
              if (runtimeGates(store).held.some((h) => h.pr === n)) return false;
              // Feedback or a job waits for this issue: the PR stays as it is, and the tick check takes it after that work.
              if (pending(issue, n)) return false;
              const wantDraft = handover === "DesignReview";
              // A snapshot draft state may predate the maintainer's change: GitHub answers, as draftAccepted() does.
              let draft = snapPr(n)?.isDraft;
              try {
                draft = g.json("pr", "view", String(n), "--json", "isDraft")?.isDraft ?? draft;
              } catch (e) {
                ignore("without the draft state, an unlabeled PR does not move", e);
                return false;
              }
              if (Boolean(draft) === wantDraft) return true;
              out.stateError = `PR #${n} has no state label and is ${draft ? "a draft" : "ready for review"}, so it cannot take ${handover} (it needs ${wantDraft ? "a draft" : "ready for review"})`;
              return false;
            };
            if (pr && (working(pr) || unlabeled(pr))) {
              g.setState(pr, STATES, handover, known(pr)); // lifecycle: publish-handover-pr
              syncVerdict(g, config, pr);
            }
          } catch (e) {
            out.stateError = firstLine(e?.stderr || e?.message || e);
          }
        }
        if (planned && issue) {
          let splitting = false;
          try {
            const i = issueOf(issue);
            const label = sizeLabel(planned.plan.size, sizesOf(config));
            if (i?.state === "open" && label && (config.labels || []).some((l) => l.group === "size") && !issueSize(i, config)) {
              g.setState(issue, sizesOf(config), label, known(issue));
              out.size = label;
            }
            const split = i?.state === "open" && isSplit(planned.plan, config);
            const wasBlocked = (i?.labels || []).some((l) => (l.name ?? l) === "Blocked");
            // A paused issue stays Blocked until `work resume` (work.mjs). A split parent stays as it is until its
            // children are filed: a failure part way leaves it in its prior state.
            if (!split && i?.state === "open" && wasBlocked && !pausedWork(store).some((p) => p.issue === issue)) {
              g.setState(issue, STATES, "Ready", known(issue)); // lifecycle: planner-unblock
              out.state = "Ready";
            }
            if (split) {
              splitting = true;
              const paused = pausedWork(store).some((p) => p.issue === issue);
              const state = APPROVED.find((s) => labelNames(i).includes(s)) ?? (wasBlocked && !paused ? "Ready" : "Triage");
              out.children = fileChildren(g, config, i, issue, planned.plan.children, state, { openIssues: fresh?.issues });
              // The parent now only tracks its children: Blocked (task breakdown), so nothing starts it again.
              if (out.children.length || Object.keys(filedChildren(i.body)).length) {
                blockBreakdown(g, issue);
                out.state = "Blocked";
              }
            }
          } catch (e) {
            // A failed split must be published again (the step retries; every part is idempotent): it leaves publish.
            if (splitting) throw e;
            out.stateError = firstLine(e?.stderr || e?.message || e);
          }
        }
        if (run.role === "verifier" && pr) {
          try {
            const v = syncVerdict(g, config, pr);
            out.verdict = v ? v.label : null;
          } catch (e) {
            out.verdictError = firstLine(e?.stderr || e?.message || e);
          }
        }
      }
    }
    const backend = backends[run.backend?.kind];
    if (run.role === "implementer") {
      removeOutbox(run);
    } else if (backend && run.backend?.agentId && archiveAfterPublish(run.role, report.status)) {
      try {
        await stopAgent(backend, run.backend, run);
        out.archived = true;
        removeOutbox(run);
      } catch (e) {
        out.archiveError = firstLine(e);
      }
    }
    return out;
  };
}

// The "publication" of a follow-up run: no GitHub call. The agent is archived (ARCHIVE) and its outbox removed.
async function archiveLocal(engine, r) {
  const out = { published: true, target: null, comment: null, local: true, archived: false };
  const backend = engine.backends?.[r.backend?.kind];
  if (backend && r.backend?.agentId && archiveAfterPublish(r.role, r.result?.status)) {
    try {
      await stopAgent(backend, r.backend, r);
      out.archived = true;
      removeOutbox(r);
    } catch (e) {
      out.archiveError = firstLine(e);
    }
  }
  return out;
}

// Publish: each reported run through engine.publisher. Without a publisher, a report stays `reported` and is still
// routed. From the PUBLISH_SIGNAL_AFTER-th failure in a row the tick queues a `run` signal.
export const PUBLISH_SIGNAL_AFTER = 3;
// How often a privacy-refused report is bounced back to its own agent session before the run fails.
export const PRIVACY_SANITIZE_MAX = 2;
function isPrivacyRefusalError(error) {
  return /GitHub publication refused/i.test(error);
}

// Bounces a privacy-refused report to the same agent session that wrote it: the session removes the private
// data and resubmits only its report (sanitizeReask), so no fresh run redoes the work. Returns true when the
// bounce was sent and the run is `running` again; false when the session cannot answer (no handle, gone,
// archived, busy, or the attempt bound is reached), in which case the caller fails the run as before. The
// turn guards (previousTurn, dispatchedAt) keep collection from taking the old refused report again.
async function bouncePrivacyRefusal(engine, r, error, failures, now) {
  const attempts = r.delivery?.sanitizeAttempts ?? 0;
  if (attempts >= PRIVACY_SANITIZE_MAX) return false;
  const backend = engine.backends?.[r.backend?.kind];
  if (!backend || !hasHandle(r.backend)) return false;
  try {
    const agent = await backend.status(r.backend);
    if (!agent || !(await readyToSend(backend, r.backend, agent, r.providerSessionKey ?? null))) return false;
    const turn = typeof backend.lastTurn === "function" ? await backend.lastTurn(r.backend) : null;
    const previousTurn = turn ? String(turn.id ?? turn.at ?? "") || null : null;
    const intentId = messageId(r.run, `sanitize:${attempts + 1}`);
    if (r.delivery?.sanitizeIntent !== intentId) {
      updateRun(engineState(engine), r.run, { delivery: { ...(r.delivery || {}), sanitizeIntent: intentId } }, now);
    }
    await deliverMessage(backend, r.backend, sanitizeReask(r.run, error), intentId, true);
    const at = new Date(now).toISOString();
    // The run is no longer reported: a Blocking count of the refused report goes with it.
    transition(engineState(engine), r.run, "running", {
      blocking: undefined,
      delivery: {
        ...(r.delivery || {}), sanitizeAttempts: attempts + 1, sanitizeIntent: null,
        publishError: error, publishFailures: failures,
        previousTurn, dispatchedAt: at, askedAt: at, failedTurn: previousTurn, idleObservedAt: null,
      },
    }, now);
    return true;
  } catch {
    return false;
  }
}
// Feedback in the binding's inbox, or a queued job, for the issue or its PR. An open run or a turn is not counted: the
// handover being published is one of them.
export function workPending(engine, issue, pr) {
  const inbox = readBinding(engineState(engine), issue)?.inbox?.length > 0;
  return inbox || readQueue(engine.dir).some(({ job }) => job && (job.issue === issue || (pr != null && job.pr === pr)));
}

export async function publish(engine, runs, snap) {
  if (!engine.publisher) return [];
  const now = engine.now();
  const out = [];
  for (const r of runs.filter((x) => x.state === "reported")) {
    try {
      // A follow-up run never reaches GitHub (its text can be private): the engine archives the agent and moves the run on.
      const res = r.role === "follow-up" ? await archiveLocal(engine, r) : await engine.publisher(r, { snap, pending: (issue, pr) => workPending(engine, issue, pr) });
      if (res?.published) {
        transition(engineState(engine), r.run, "published", { delivery: { ...(r.delivery || {}), published: res, publishError: null, publishFailures: 0 }, ...(res.pr && !r.ref?.pr ? { ref: { ...r.ref, pr: res.pr } } : {}), ...recordPublishReconciliation(engine, r, res, now),...(res.archived ? { archived: new Date(now).toISOString() } : {}) }, now);
        out.push({ run: r.run, to: "published", target: res.target ?? null });
      }
    } catch (e) {
      const error = firstLine(e);
      const failures = (r.delivery?.publishFailures ?? 0) + 1;
      if (isPrivacyRefusalError(error)) {
        if (await bouncePrivacyRefusal(engine, r, error, failures, now)) {
          out.push({ run: r.run, to: "running", reason: "privacy-sanitize", publishError: error, failures, ref: r.ref, role: r.role });
          continue;
        }
        transition(engineState(engine), r.run, "failed", {
          delivery: { ...(r.delivery || {}), publishError: error, publishFailures: failures },
          result: { ...(r.result || {}), status: "failed", summary: error },
        }, now);
        out.push({ run: r.run, to: "failed", reason: "privacy-refusal", publishError: error, failures, ref: r.ref, role: r.role });
      } else {
        updateRun(engineState(engine), r.run, { delivery: { ...(r.delivery || {}), publishError: error, publishFailures: failures } }, now);
        out.push({ run: r.run, error, failures, ref: r.ref, role: r.role });
      }
    }
  }
  return out;
}
