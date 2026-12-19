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
//      PendingDesign: the label never shows before the marker that makes later maintainer input count;
//   4. archives the agent when the role's policy says so (ARCHIVE), and then removes its outbox folder.
// The engine then records `published`. Every GitHub write goes through the injected gh layer (github.mjs shape:
// issueItems, comment, json, gh, list); tests pass a fake.
import { ignore } from "../../../shared/ignore.mjs";
import { pausedWork } from "../config/runtime.mjs";
import { makeGh } from "../github.mjs";
import { token as appToken } from "../identity.mjs";
import { extractReport, trustedReport, validateReport } from "../report.mjs";
import { repoSlug } from "../state.mjs";
import { STATES } from "../protocol.mjs";
import { syncVerdict } from "../verdict.mjs";
import { engineState } from "./state/index.mjs";
import { hasHandle, transition, updateRun } from "./runs.mjs";
import { livePrHead, reconcileVerifierHead, recordPublishReconciliation, removeOutbox, sanitizeReask } from "./delivery.mjs";
import { deliverMessage, messageId, readyToSend } from "./recovery.mjs";
import { issueSize, isSplit, sizeLabel, sizesOf, extractPlan, planOptions } from "../plan.mjs";
import { COMMENT_MAX, commentBody } from "./comment-body.mjs";
import { assertPublicText } from "../../../server/github-privacy.mjs";
import { stopAgent } from "./stop.mjs";

// The states that approve an issue as work: a split's children are filed in the parent's.
const APPROVED = ["Ready", "Backlog"];
const labelsOf = (i) => (i?.labels || []).map((l) => l.name ?? l);
const CHILD_LINE = /^\s*[-*] \[[ xX]\] #(\d+)\b.*<!-- apm:child (\S+) -->/gm;
// The children already filed for a parent, from its tracker checklist: { key: number }.
export const filedChildren = (body) => Object.fromEntries([...String(body || "").matchAll(CHILD_LINE)].map((m) => [m[2], Number(m[1])]));
// Files a split's children in order (each depends only on earlier ones) and keeps the parent's tracker checklist,
// `- [ ] #<n> <title> <!-- apm:child <key> -->`, up to date after each, so a publish that stops halfway resumes
// without filing twice. Returns [{ key, issue, state }] for the children filed now.
function fileChildren(g, config, parent, number, children, state) {
  const sizes = sizesOf(config);
  const inherited = labelsOf(parent).filter((l) => /^(?:Priority|Area):/.test(l));
  const nums = filedChildren(parent.body);
  let body = String(parent.body || "").replace(/\s+$/, "");
  const out = [];
  // GitHub's REST relations take an issue's id, not its number.
  const ids = new Map();
  const idOf = (n) => {
    if (!ids.has(n)) ids.set(n, g.json("api", `repos/{owner}/{repo}/issues/${n}`)?.id ?? null);
    return ids.get(n);
  };
  for (const c of children || []) {
    if (nums[c.key]) continue;
    const deps = c.dependsOn.map((d) => (typeof d === "number" ? d : nums[d])).filter(Boolean);
    const text = [c.body.trim(), `Part of #${number}.`, ...deps.map((n) => `Depends on #${n}`)].join("\n\n");
    const labels = [state, sizeLabel(c.size, sizes), ...inherited].filter(Boolean);
    const made = g.json("api", "-X", "POST", "repos/{owner}/{repo}/issues", "-f", `title=${c.title}`, "-f", `body=${text}`, ...labels.flatMap((l) => ["-f", `labels[]=${l}`]));
    if (!made?.number) throw new Error(`filing child ${c.key} of #${number} returned no issue`);
    nums[c.key] = made.number;
    if (made.id) ids.set(made.number, made.id);
    // The native relations (the board, GitHub's own views and admission read them first): a sub-issue of the parent,
    // blocked by each dependency. Best effort: the body's lines above still carry both.
    const relations = [];
    try {
      g.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${number}/sub_issues`, "-F", `sub_issue_id=${idOf(made.number)}`);
    } catch (e) {
      relations.push(`sub-issue: ${String(e?.stderr || e?.message || e).split("\n")[0]}`);
    }
    for (const d of deps) {
      try {
        g.gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${made.number}/dependencies/blocked_by`, "-F", `issue_id=${idOf(d)}`);
      } catch (e) {
        relations.push(`blocked by #${d}: ${String(e?.stderr || e?.message || e).split("\n")[0]}`);
      }
    }
    if (c.type) {
      try {
        g.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${made.number}`, "-f", `type=${c.type}`);
      } catch (e) {
        ignore("a repository without issue types", e);
      }
    }
    if (!/^#{1,6} Children\s*$/m.test(body)) body += "\n\n## Children\n";
    body += `\n- [ ] #${made.number} ${c.title} <!-- apm:child ${c.key} -->`;
    g.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/issues/${number}`, "-f", `body=${body}`);
    out.push({ key: c.key, issue: made.number, state, ...(relations.length ? { relationErrors: relations } : {}) });
  }
  return out;
}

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
export const ARCHIVE = { verifier: "always", reviewer: "always", implementer: "never", planner: "done", setup: "done" };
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
  return async function publish(run) {
    const report = run.result;
    const errors = validateReport(report);
    if (errors.length) throw new Error(`run ${run.run}: invalid report: ${errors.join("; ")}`);
    const body = commentBody(run.delivery?.text || "", { ...report, run: run.run });
    assertPublicText(body);
    const strict = extractReport(body);
    if (strict.errors.length) throw new Error(`run ${run.run}: the comment would not parse: ${strict.errors.join("; ")}`);
    const planned = run.role === "planner" && report.status === "planned" ? extractPlan(body, planOptions(config, { issueType: run.issueType })) : null;
    if (planned && !planned.plan) throw new Error(`run ${run.run}: invalid plan: ${planned.errors.join("; ")}`);
    const target = targetOf(run);
    const out = { published: true, target, comment: null, verdict: null, archived: false };
    if (target) {
      const g = await ghOf();
      const pr = run.ref?.pr ?? report.pr;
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
            out.verdictError = String(e?.stderr || e?.message || e).trim().split("\n")[0];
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
          const live = g.json("api", `repos/{owner}/{repo}/issues/${plannedIssue}`);
          const label = sizeLabel(planned.plan.size, sizesOf(config));
          const others = (live?.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter((n) => sizesOf(config).includes(n) && n !== label);
          if (live?.state === "open" && label && others.length === 1 && others[0] === run.sizeAtStart) {
            g.setState(plannedIssue, sizesOf(config), label);
            out.size = label;
          }
        }
        // The link a stalled card points at: the comment already there, or the one just posted.
        out.commentUrl = posted ? posted.url ?? null : commentUrl(g.comment(target, body));
        out.comment = posted ? "already posted" : "posted";
        const issue = run.ref?.issue ?? report.issue;
        // After the marked comment, so a maintainer who sees the new label has a comment whose marker is older than
        // theirs. Only a state that is still Working moves: a retry, or a worker that already moved it, changes nothing.
        const handover = run.role === "implementer" ? { "awaiting-approval": "PendingReview", "design-review": "PendingDesign" }[report.status] : null;
        if (handover) {
          try {
            // An awaiting-approval handover also moves a PendingDesign target when the PR is no longer a draft: the
            // design was accepted (Ready for review) and nothing else moves it on.
            let accepted = false;
            if (handover === "PendingReview" && pr) {
              try {
                accepted = g.json("pr", "view", String(pr), "--json", "isDraft")?.isDraft === false;
              } catch (e) {
                ignore("without the draft state, only a Working target moves", e);
              }
            }
            const working = (n) => (g.json("api", `repos/{owner}/{repo}/issues/${n}`)?.labels || []).some((l) => {
              const name = l.name ?? l;
              return name === "Working" || (accepted && name === "PendingDesign");
            });
            if (issue && working(issue)) {
              g.setState(issue, STATES, handover); // lifecycle: publish-handover
              out.state = handover;
            }
            if (pr && working(pr)) {
              g.setState(pr, STATES, handover); // lifecycle: publish-handover-pr
              syncVerdict(g, config, pr);
            }
          } catch (e) {
            out.stateError = String(e?.stderr || e?.message || e).trim().split("\n")[0];
          }
        }
        if (planned && issue) {
          let splitting = false;
          try {
            const i = g.json("api", `repos/{owner}/{repo}/issues/${issue}`);
            const label = sizeLabel(planned.plan.size, sizesOf(config));
            if (i?.state === "open" && label && (config.labels || []).some((l) => l.group === "size") && !issueSize(i, config)) {
              g.setState(issue, sizesOf(config), label);
              out.size = label;
            }
            const split = i?.state === "open" && isSplit(planned.plan, config);
            const wasBlocked = (i?.labels || []).some((l) => (l.name ?? l) === "Blocked");
            // A paused issue stays Blocked until `work resume` (work.mjs). A split parent stays as it is until its
            // children are filed: a failure part way leaves it in its prior state.
            if (!split && i?.state === "open" && wasBlocked && !pausedWork(store).some((p) => p.issue === issue)) {
              g.setState(issue, STATES, "Ready"); // lifecycle: planner-unblock
              out.state = "Ready";
            }
            if (split) {
              splitting = true;
              const paused = pausedWork(store).some((p) => p.issue === issue);
              const state = APPROVED.find((s) => labelsOf(i).includes(s)) ?? (wasBlocked && !paused ? "Ready" : "Triage");
              out.children = fileChildren(g, config, i, issue, planned.plan.children, state);
              // The parent now only tracks its children: Blocked (task breakdown), so nothing starts it again.
              if (out.children.length || Object.keys(filedChildren(i.body)).length) {
                blockBreakdown(g, issue);
                out.state = "Blocked";
              }
            }
          } catch (e) {
            // A failed split must be published again (the step retries; every part is idempotent): it leaves publish.
            if (splitting) throw e;
            out.stateError = String(e?.stderr || e?.message || e).trim().split("\n")[0];
          }
        }
        if (run.role === "verifier" && pr) {
          try {
            const v = syncVerdict(g, config, pr);
            out.verdict = v ? v.label : null;
          } catch (e) {
            out.verdictError = String(e?.stderr || e?.message || e).trim().split("\n")[0];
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
        out.archiveError = String(e?.message || e).split("\n")[0];
      }
    }
    return out;
  };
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
    transition(engineState(engine), r.run, "running", {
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
export async function publish(engine, runs) {
  if (!engine.publisher) return [];
  const now = engine.now();
  const out = [];
  for (const r of runs.filter((x) => x.state === "reported")) {
    try {
      const res = await engine.publisher(r);
      if (res?.published) {
        transition(engineState(engine), r.run, "published", { delivery: { ...(r.delivery || {}), published: res, publishError: null, publishFailures: 0 }, ...recordPublishReconciliation(engine, r, res, now), ...(res.archived ? { archived: new Date(now).toISOString() } : {}) }, now);
        out.push({ run: r.run, to: "published", target: res.target ?? null });
      }
    } catch (e) {
      const error = String(e?.message || e).split("\n")[0];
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
