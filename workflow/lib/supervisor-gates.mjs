// Deterministic Autopilot gate commands (`apm-flow supervisor approve`, `allow` and `answer`).
//
// Both commands enforce that an agent caller (`PASEO_AGENT_ID`) MUST be the exact `authorizedAgentId` bound when the
// maintainer explicitly clicked Autopilot / Start supervisor in Paseo. Engine auto-created agents have no such binding
// and are hard-refused here and by the permission broker.
import { execFileSync } from "node:child_process";
import { firstLine, sameName, shortSha } from "../../shared/helpers.mjs";
import { ignore } from "../../shared/ignore.mjs";
import { labelNames } from "../../shared/queue-order.mjs";
import { unattendedAllow } from "./config/commands.mjs";
import { durationMs } from "./engine/asktimeout.mjs";
import { listRuns, readRun } from "./engine/runs.mjs";
import { readSnapshot } from "./engine/snapshot.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { prApprovalProof } from "./engine/supervisor.mjs";
import { recordSupervisorOutcome } from "./engine/supervisor-status.mjs";
import { humanGhEnv, isAgentSession, parseGhLogin } from "./identity.mjs";
import { isMaintainer } from "./protocol.mjs";
import { repoSlug } from "./state.mjs";
import { isAuthorizedAgent, supervisorModeOf } from "./supervisor-mode.mjs";
import { approvedOnHead } from "./supervisor-approval.mjs";
import { isNativeQuestion } from "./broker.mjs";
import { answerPermission, bindingHandle, bindingRun, findBindingForPermission, freshDecision, isQuestionAsk, notePermission } from "./engine/permissions.mjs";

const FULL_SHA = /^[a-f0-9]{40}$/;
export const WORKER_ALLOW_ROLES = ["implementer", "planner", "reviewer", "verifier"];
export const MAX_ALLOW_MS = 6 * 3600_000;

const NOT_AUTHORIZED = "only the maintainer-authorized Autopilot supervisor agent may run this command; record the missing rights with `apm-flow supervisor say` so the maintainer can click Create new supervisor on the board";

export function assertAutopilotAuthorized(dir, paseoAgentId, env = process.env) {
  if (!paseoAgentId) {
    if (isAgentSession(env)) {
      throw new Error(NOT_AUTHORIZED);
    }
    return;
  }
  if (!isAuthorizedAgent(dir, paseoAgentId)) {
    throw new Error(NOT_AUTHORIZED);
  }
}

// A gate failure keeps its message and carries a `gateCode` that the failed outcome records (supervisor-status.mjs maps it
// to the plain card note). A failure with no code is `other`.
const gateError = (gateCode, message) => Object.assign(new Error(message), { gateCode });

function defaultGhExec(root, args) {
  // PR approval always runs through the maintainer's own authenticated `gh` CLI, not the bot wrapper.
  return execFileSync("gh", args, { cwd: root, env: humanGhEnv(process.env), encoding: "utf8", timeout: 15_000 }).trim();
}

// True when a maintainer's newest Approve/Request-changes review on commit `head` is an approval (merge.mjs approvalOf).
// Reads every page of the PR's reviews; a failed read throws, so the caller refuses (fail closed).
function liveApprovedOnHead(prNum, slug, head, maintainers, ghExec) {
  let out;
  try {
    out = ghExec(["api", `repos/${slug}/pulls/${prNum}/reviews`, "--paginate", "--jq", '.[] | [.user.login, .state, .commit_id] | @tsv']);
  } catch (e) {
    throw new Error(`PR #${prNum} reviews could not be read: ${firstLine(e)}`, { cause: e });
  }
  const reviews = String(out || "").split("\n").map((l) => l.split("\t")).map(([login, state, commit]) => ({ login, state, commit }));
  return approvedOnHead(reviews, head, maintainers);
}

// Deterministically verifies every PR approval gate and submits an `automated review` APPROVE bound to `commit_id`.
export function approvePrGated({ dir, root, pr, head, maintainers = null, reason = "", paseoAgentId = null, env = process.env, ghExec = (args) => defaultGhExec(root, args), now = Date.now() }) {
  assertAutopilotAuthorized(dir, paseoAgentId, env);
  const prNum = Number(pr);
  if (!Number.isSafeInteger(prNum) || prNum <= 0) throw new Error("supervisor approve <pr> --head <40-char-sha>");
  if (!FULL_SHA.test(String(head || ""))) throw new Error("supervisor approve requires a full 40-char --head SHA");

  if (!Array.isArray(maintainers) || !maintainers.length) throw new Error("supervisor approve needs the configured maintainers to judge existing approvals");

  const st = stateOf(dir);
  let snap = null;
  const readSnapOnce = () => (snap ??= readSnapshot(dir));
  const prTitle = () => readSnapOnce()?.prs?.find((p) => p.number === prNum)?.title ?? null;

  let proof;
  let login;
  let note;
  let posted;
  try {
    proof = prApprovalProof(prNum, head, listRuns(st));
    if (!proof.verified) {
      throw gateError("verifier-proof", `PR #${prNum} at ${shortSha(head)} failed verifier proof (recorded=${proof.recorded}, verdict=${proof.verdict}, live=${proof.live}, newer=${proof.newer})`);
    }

    const rawLogin = String(ghExec(["api", "user", "--jq", ".login"]) || "").trim();
    login = parseGhLogin(rawLogin);
    if (!login) {
      throw new Error(`PR approval requires an authenticated maintainer GitHub account, not ${JSON.stringify(rawLogin || "none")}`);
    }

    // The merge gate counts only maintainers' approvals: any other account would approve the same head again and again.
    if (!isMaintainer(login, maintainers)) throw new Error(`PR approval requires a configured maintainer account, not ${login}`);

    const slug = repoSlug(root);
    const view = JSON.parse(ghExec(["pr", "view", String(prNum), "-R", slug, "--json", "state,headRefOid,isDraft,isCrossRepository,baseRefName,mergeable,reviewDecision,labels,author"]));
    const defaultBranch = readSnapOnce()?.defaultBranch || "main";
    const labels = labelNames(view);

    if (view.state !== "OPEN") throw new Error(`PR #${prNum} is ${view.state}, not OPEN`);
    if (view.headRefOid !== head) throw gateError("head-moved", `PR #${prNum} head moved (${view.headRefOid} !== ${head})`);
    if (view.isDraft) throw new Error(`PR #${prNum} is a draft`);
    if (view.isCrossRepository !== false) throw new Error(`PR #${prNum} is from a fork`);
    if (view.baseRefName !== defaultBranch) throw new Error(`PR #${prNum} targets ${view.baseRefName}, not ${defaultBranch}`);
    if (labels.some((l) => ["Manual", "Blocked", "Working"].includes(l))) throw new Error(`PR #${prNum} carries blocking label (${labels.join(", ")})`);
    // Only CONFLICTING is a conflict: UNKNOWN is GitHub still computing after a push, so it keeps the general note.
    if (view.mergeable !== "MERGEABLE") throw view.mergeable === "CONFLICTING" ? gateError("not-mergeable", `PR #${prNum} is not MERGEABLE (${view.mergeable})`) : new Error(`PR #${prNum} is not MERGEABLE (${view.mergeable})`);
    if (view.reviewDecision === "CHANGES_REQUESTED") throw gateError("changes-requested", `PR #${prNum} has unresolved change requests`);
    // `reviewDecision` keeps an older commit's approval after a push, so the head's own reviews decide (as the merge gate does).
    if (liveApprovedOnHead(prNum, slug, head, maintainers, ghExec)) throw gateError("already-approved", `PR #${prNum} is already APPROVED on head ${shortSha(head)}`);
    if (!view.author?.login) throw new Error(`PR #${prNum} author could not be verified`);
    if (sameName(view.author.login, login)) {
      throw gateError("self-authored", `maintainer account ${login} authored PR #${prNum}; cannot self-approve`);
    }

    let checks;
    try {
      checks = JSON.parse(ghExec(["pr", "checks", String(prNum), "-R", slug, "--json", "name,bucket,state"]));
    } catch (e) {
      throw new Error(`PR #${prNum} checks could not be verified: ${firstLine(e)}`, { cause: e });
    }
    const badChecks = (checks || []).filter((c) => !["pass", "skipping"].includes(String(c.bucket || "").toLowerCase()));
    if (badChecks.length) {
      throw gateError("checks", `PR #${prNum} has non-green checks: ${badChecks.map((c) => `${c.name}(${c.bucket || c.state})`).join(", ")}`);
    }

    note = String(reason || "").trim();
    const body = `automated review: verified head ${head} (verifier run ${proof.run}).${note ? ` ${note}` : ""}`;
    posted = ghExec(["api", `repos/${slug}/pulls/${prNum}/reviews`, "--method", "POST", "-f", "event=APPROVE", "-f", `commit_id=${head}`, "-f", `body=${body}`]);
  } catch (e) {
    if (paseoAgentId) {
      const msg = firstLine(e);
      try {
        recordSupervisorOutcome(st, `pr:${prNum}:${head}`, {
          kind: "pr",
          state: "failed",
          pr: prNum,
          head,
          title: prTitle(),
          note: msg,
          code: e?.gateCode ?? "other",
          by: `supervisor:${paseoAgentId.slice(0, 8)}`,
          agentId: paseoAgentId,
        }, now);
      } catch (err) {
        ignore("best-effort failed outcome write", err);
      }
      st.events.append({ kind: "supervisor.approve-failed", pr: prNum, head, reason: msg, agentId: paseoAgentId }, now);
    }
    throw e;
  }

  let reviewId = null;
  try {
    const parsed = JSON.parse(String(posted || ""));
    reviewId = parsed?.id != null ? String(parsed.id) : null;
  } catch {
    reviewId = null;
  }
  st.events.append({ kind: "supervisor.approve", pr: prNum, head, verifierRun: proof.run, by: login, agentId: paseoAgentId, ...(reviewId ? { reviewId } : {}), ...(reviewId ? { id: `review:${reviewId}` } : {}) }, now);
  st.events.append({ kind: "approval", pr: prNum, head, by: login, role: "supervisor", decision: "approved", reason: "supervisor", id: reviewId ? `review:${reviewId}` : `supervisor:${head}:${proof.run}`, ...(paseoAgentId ? { agentId: paseoAgentId } : {}), decidedAt: new Date(now).toISOString() }, now);
  if (paseoAgentId) {
    try {
      recordSupervisorOutcome(st, `pr:${prNum}:${head}`, {
        kind: "pr",
        state: "handled",
        pr: prNum,
        head,
        title: prTitle(),
        note: note || null,
        summary: note ? `Approved: ${note}` : "Approved PR",
        by: `supervisor:${paseoAgentId.slice(0, 8)}`,
        agentId: paseoAgentId,
        ...(reviewId ? { reviewId } : {}),
      }, now);
    } catch (err) {
      ignore("best-effort handled outcome write after PR approval", err);
    }
  }
  return { pr: prNum, head, run: proof.run, by: login, ...(reviewId ? { reviewId } : {}) };
}

const refuse = (message, code = "REFUSED") => Object.assign(new Error(message), { code });

// Answers one pending worker permission request once (allow or deny) with a reason, as the authorized Autopilot agent.
// Never writes a grant. Refuses a question, a Tier 0 or rule deny (the broker decides again now), `allow` on a held or
// broker-error wait, any answer on a filing, the supervisor's own requests and any caller but the bound authorized
// agent. `backend` is the engine's Paseo backend.
export async function answerPermissionGated({ dir, config, store, run, request, answer, reason = "", paseoAgentId = null, backend, now = Date.now() }) {
  if (!paseoAgentId || !isAuthorizedAgent(dir, paseoAgentId)) throw refuse(NOT_AUTHORIZED, "NOT_AUTHORIZED");
  if (supervisorModeOf(config, dir) !== "autopilot") throw refuse("supervisor answer needs autopilot mode");
  const why = String(reason || "").trim();
  const state = stateOf(dir);
  const by = `supervisor:${paseoAgentId.slice(0, 8)}`;
  let target = null;
  const failAnswer = (e) => {
    if (e?.code !== "NOT_PENDING" && run && request) {
      const msg = firstLine(e);
      try {
        recordSupervisorOutcome(state, `p:${run}:${request}`, {
          kind: "permission",
          state: "failed",
          run,
          request,
          ref: target?.r?.ref ?? null,
          subject: target?.ask?.subject ?? null,
          title: target?.ask?.subject ?? null,
          note: msg,
          by,
          agentId: paseoAgentId,
        }, now);
      } catch (err) {
        ignore("best-effort failed outcome write", err);
      }
      state.events.append({
        kind: "supervisor.answer-failed",
        run,
        request,
        answer: answer ?? null,
        reason: msg,
        agentId: paseoAgentId,
        ...(target?.r?.ref ? { ref: target.r.ref } : {}),
      }, now);
    }
    throw e;
  };

  let res;
  try {
    if (!why) throw refuse("supervisor answer requires a non-empty --reason");
    const usage = "supervisor answer <run> <request> allow|deny|ask --reason <text>";
    if (answer !== "allow" && answer !== "deny" && answer !== "ask") throw refuse(usage);
    if (!run || !request) throw refuse(usage);
    if (run === "supervisor" || run === "overseer") throw refuse(`supervisor answer cannot answer the ${run}'s own requests`);

    const live = readRun(state, run);
    if (live && live.permissions?.[request] === "pending") target = { r: live, ask: live.asks?.[request] ?? null };
    else {
      const b = findBindingForPermission(state, run, request);
      if (b && b.permissions?.[request] === "pending" && bindingHandle(b)) target = { r: bindingRun(b), ask: b.asks?.[request] ?? null };
    }
    if (!target) throw refuse(`run ${run} has no pending request ${request}`, "NOT_PENDING");
    if (isQuestionAsk(target.ask)) throw refuse("supervisor answer cannot answer a question; the maintainer does");

    const engine = { dir, config, store, now: () => now };
    // `ask` leaves the decision with the maintainer: it records the note, resolves nothing and sends nothing to the backend.
    if (answer === "ask") return { ...notePermission(engine, run, request, { by, note: why }), answer: "ask" };
    const agent = await backend.status(target.r.backend);
    const listed = (Array.isArray(agent?.requests) ? agent.requests : []).find((q) => q?.id === request);
    if (!listed) throw refuse(`the agent no longer lists request ${request}`, "NOT_PENDING");
    if (isNativeQuestion(listed)) throw refuse("supervisor answer cannot answer a question; the maintainer does");
    const d = freshDecision(engine, target.r, listed);
    if (d.decision === "deny") throw refuse(`the broker denies this request now (${d.rule}); it cannot be allowed or answered here`);
    // Only the maintainer may allow a request the broker could not judge, or one no standing allowance may settle (the
    // line names a Tier 0 invariant, spawns an agent, or leaves the worktree). A deny gives no rights, so the supervisor
    // may deny those. A filing stays with the maintainer for both answers: a deny drops the finding. A decision that
    // throws (`broker-error`) carries no `held`, so the stored ask, or else the command text, also marks a filing.
    const brokerError = String(d.rule).startsWith("broker-error");
    if (d.held === "maintainer" || target.ask?.held === "maintainer") throw refuse("Only the maintainer can answer this request.");
    const filing = d.held === "intake-file" || target.ask?.held === "intake-file" || (brokerError && /\brequest\s+file\b/.test(String(d.subject ?? "")));
    if (filing) throw refuse("this request waits for the maintainer (intake-file); the supervisor cannot answer it");
    const adminAsk = d.held === "admin-ask" || target.ask?.held === "admin-ask" || (brokerError && /\b(?:profile\s+(?:set|unset|edit)|engine\s+handoff)\b/.test(String(d.subject ?? "")));
    if (adminAsk) throw refuse("this request waits for the maintainer (admin-ask); the supervisor cannot answer it");
    if (answer === "allow") {
      if (brokerError) throw refuse(`the broker could not judge this request (${d.rule}); only the maintainer can allow it`);
      if (d.held) throw refuse(`this request waits for the maintainer (${d.held}${d.heldWhy ? `: ${d.heldWhy}` : ""}); the supervisor can deny it but cannot allow it; do not send allow again, deny with the fix or answer ask`);
    }

    res = await answerPermission(engine, run, request, answer === "allow" ? "once" : "deny", { by, backend, reason: why, resolutionBy: "supervisor" });
  } catch (e) {
    failAnswer(e);
  }

  const summary = answer === "allow" ? `Allowed once: ${why}` : `Denied: ${why}`;
  try {
    recordSupervisorOutcome(state, `p:${run}:${request}`, {
      kind: "permission",
      state: "handled",
      run,
      request,
      answer,
      ref: target.r?.ref ?? null,
      subject: target.ask?.subject ?? null,
      title: target.ask?.subject ?? null,
      note: why,
      summary,
      by,
      agentId: paseoAgentId,
    }, now);
  } catch (err) {
    ignore("best-effort handled outcome write after permission answer", err);
  }
  return res;
}

// Grants a bounded (<= 6h) worktree-scoped unattended-allow entry for a worker role (never for `supervisor`).
export function allowWorkerGated({ dir, store, role, forDuration = "6h", reason = "", paseoAgentId = null, env = process.env, now = Date.now() }) {
  assertAutopilotAuthorized(dir, paseoAgentId, env);
  if (!WORKER_ALLOW_ROLES.includes(role)) {
    throw new Error(`supervisor allow --role must be one of ${WORKER_ALLOW_ROLES.join(", ")} (never supervisor)`);
  }
  const ms = durationMs(forDuration);
  if (!ms || ms <= 0 || ms > MAX_ALLOW_MS) {
    throw new Error("supervisor allow --for must be between 1s and 6h");
  }
  const by = paseoAgentId ? `supervisor:${paseoAgentId.slice(0, 8)}` : "maintainer";
  const res = unattendedAllow(store, {
    role,
    for: forDuration,
    reason: String(reason || "").trim() || "Autopilot supervisor: worktree-scoped routine approvals",
    by,
  });
  stateOf(dir).events.append({ kind: "supervisor.allow", role, for: forDuration, agentId: paseoAgentId, by }, now);
  return res;
}
