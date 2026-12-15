// Deterministic Autopilot gate commands (`apm-flow supervisor approve` and `apm-flow supervisor allow`).
//
// Both commands enforce that an agent caller (`PASEO_AGENT_ID`) MUST be the exact `authorizedAgentId` bound when the
// maintainer explicitly clicked Autopilot / Start supervisor in Paseo. Engine auto-created agents have no such binding
// and are hard-refused here and by the permission broker.
import { execFileSync } from "node:child_process";
import { unattendedAllow } from "./config/commands.mjs";
import { durationMs } from "./engine/asktimeout.mjs";
import { listRuns } from "./engine/runs.mjs";
import { readSnapshot } from "./engine/snapshot.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { prApprovalProof } from "./engine/supervisor.mjs";
import { isAgentSession } from "./identity.mjs";
import { repoSlug } from "./state.mjs";
import { isAuthorizedAgent } from "./supervisor-mode.mjs";

const FULL_SHA = /^[a-f0-9]{40}$/;
export const WORKER_ALLOW_ROLES = ["implementer", "planner", "reviewer", "verifier"];
export const MAX_ALLOW_MS = 6 * 3600_000;

export function assertAutopilotAuthorized(dir, paseoAgentId, env = process.env) {
  if (!paseoAgentId) {
    if (isAgentSession(env)) {
      throw new Error("only the maintainer-authorized Autopilot supervisor agent may run this command; re-authorize in Paseo");
    }
    return;
  }
  if (!isAuthorizedAgent(dir, paseoAgentId)) {
    throw new Error("only the maintainer-authorized Autopilot supervisor agent may run this command; re-authorize in Paseo");
  }
}

function defaultGhExec(root, args) {
  // Explicitly bypass the APM bot identity wrapper (`APM_IDENTITY=human`) and strip bot tokens so PR approval
  // always runs through the maintainer's own authenticated `gh` CLI.
  const { GH_TOKEN: _bt, GITHUB_TOKEN: _gt, ...rest } = process.env;
  return execFileSync("gh", args, { cwd: root, env: { ...rest, APM_IDENTITY: "human" }, encoding: "utf8", timeout: 15_000 }).trim();
}

// Deterministically verifies every PR approval gate and submits an `automated review` APPROVE bound to `commit_id`.
export function approvePrGated({ dir, root, pr, head, reason = "", paseoAgentId = null, env = process.env, ghExec = (args) => defaultGhExec(root, args), now = Date.now() }) {
  assertAutopilotAuthorized(dir, paseoAgentId, env);
  const prNum = Number(pr);
  if (!Number.isSafeInteger(prNum) || prNum <= 0) throw new Error("supervisor approve <pr> --head <40-char-sha>");
  if (!FULL_SHA.test(String(head || ""))) throw new Error("supervisor approve requires a full 40-char --head SHA");

  const st = stateOf(dir);
  const proof = prApprovalProof(prNum, head, listRuns(st));
  if (!proof.verified) {
    throw new Error(`PR #${prNum} at ${head.slice(0, 7)} failed verifier proof (recorded=${proof.recorded}, verdict=${proof.verdict}, live=${proof.live}, newer=${proof.newer})`);
  }

  const login = String(ghExec(["api", "user", "--jq", ".login"]) || "").trim();
  if (!login || login.endsWith("[bot]")) {
    throw new Error(`PR approval requires an authenticated maintainer GitHub account, not ${JSON.stringify(login || "none")}`);
  }

  const slug = repoSlug(root);
  const view = JSON.parse(ghExec(["pr", "view", String(prNum), "-R", slug, "--json", "state,headRefOid,isDraft,isCrossRepository,baseRefName,mergeable,reviewDecision,labels,author"]));
  const snap = readSnapshot(dir);
  const defaultBranch = snap?.defaultBranch || "main";
  const labels = (view.labels || []).map((l) => (typeof l === "string" ? l : l?.name)).filter(Boolean);

  if (view.state !== "OPEN") throw new Error(`PR #${prNum} is ${view.state}, not OPEN`);
  if (view.headRefOid !== head) throw new Error(`PR #${prNum} head moved (${view.headRefOid} !== ${head})`);
  if (view.isDraft) throw new Error(`PR #${prNum} is a draft`);
  if (view.isCrossRepository !== false) throw new Error(`PR #${prNum} is from a fork`);
  if (view.baseRefName !== defaultBranch) throw new Error(`PR #${prNum} targets ${view.baseRefName}, not ${defaultBranch}`);
  if (labels.some((l) => ["Manual", "Blocked", "Working"].includes(l))) throw new Error(`PR #${prNum} carries blocking label (${labels.join(", ")})`);
  if (view.mergeable !== "MERGEABLE") throw new Error(`PR #${prNum} is not MERGEABLE (${view.mergeable})`);
  if (view.reviewDecision === "CHANGES_REQUESTED") throw new Error(`PR #${prNum} has unresolved change requests`);
  if (view.reviewDecision === "APPROVED") throw new Error(`PR #${prNum} is already APPROVED`);
  if (!view.author?.login) throw new Error(`PR #${prNum} author could not be verified`);
  if (view.author.login.toLowerCase() === login.toLowerCase()) {
    throw new Error(`maintainer account ${login} authored PR #${prNum}; cannot self-approve`);
  }

  let checks;
  try {
    checks = JSON.parse(ghExec(["pr", "checks", String(prNum), "-R", slug, "--json", "name,bucket,state"]));
  } catch (e) {
    throw new Error(`PR #${prNum} checks could not be verified: ${String(e?.message || e).split("\n")[0]}`, { cause: e });
  }
  const badChecks = (checks || []).filter((c) => !["pass", "skipping"].includes(String(c.bucket || "").toLowerCase()));
  if (badChecks.length) {
    throw new Error(`PR #${prNum} has non-green checks: ${badChecks.map((c) => `${c.name}(${c.bucket || c.state})`).join(", ")}`);
  }

  const note = String(reason || "").trim();
  const body = `automated review: verified head ${head} (verifier run ${proof.run}).${note ? ` ${note}` : ""}`;
  ghExec(["api", `repos/${slug}/pulls/${prNum}/reviews`, "--method", "POST", "-f", "event=APPROVE", "-f", `commit_id=${head}`, "-f", `body=${body}`]);
  st.events.append({ kind: "supervisor.approve", pr: prNum, head, verifierRun: proof.run, by: login, agentId: paseoAgentId }, now);
  return { pr: prNum, head, run: proof.run, by: login };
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
