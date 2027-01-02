// Deterministic Autopilot gate commands (`apm-flow supervisor approve`, `allow` and `answer`).
//
// Both commands enforce that an agent caller (`PASEO_AGENT_ID`) MUST be the exact `authorizedAgentId` bound when the
// maintainer explicitly clicked Autopilot / Start supervisor in Paseo. Engine auto-created agents have no such binding
// and are hard-refused here and by the permission broker.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { applyRenamedKeys, coherence, validateHomeFile, validateValue } from "../../shared/config-schema.mjs";
import { firstLine, sameName, shortSha } from "../../shared/helpers.mjs";
import { ignore } from "../../shared/ignore.mjs";
import { labelNames } from "../../shared/queue-order.mjs";
import { unattendedAllow } from "./config/commands.mjs";
import { repoLayer } from "./config/resolve.mjs";
import { durationMs } from "./engine/asktimeout.mjs";
import { listRuns, readRun } from "./engine/runs.mjs";
import { readSnapshot } from "./engine/snapshot.mjs";
import { stateOf } from "./engine/state/index.mjs";
import { prApprovalProof } from "./engine/supervisor.mjs";
import { recordSupervisorOutcome } from "./engine/supervisor-status.mjs";
import { humanGhEnv, isAgentSession, parseGhLogin } from "./identity.mjs";
import { readRepoBase } from "./config/repo-base.mjs";
import { isMaintainer } from "./protocol.mjs";
import { repoSlug } from "./state.mjs";
import { isAuthorizedAgent, supervisorModeOf } from "./supervisor-mode.mjs";
import { activeChangeRequests, approvedOnHead, liveDesignAcceptedAt, livePrReviews, reviewRespectedByVerifier } from "./supervisor-approval.mjs";
import { extractReport } from "./report.mjs";
import { isNativeQuestion } from "./broker.mjs";
import { contractChanges, isContractTestFile, normalizeRepoPath } from "./core-contracts.mjs";
import { toolsFor } from "./providers/index.mjs";
import { parseCommand, simples } from "./parse-cmd.mjs";
import { runs, throughXargs, wrapperChain, wrapsCodeString } from "./rules.mjs";
import { hostContext, answerPermission, bindingHandle, bindingRun, findBindingForPermission, freshDecision, isQuestionAsk, notePermission } from "./engine/permissions.mjs";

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
const gateError = (gateCode, message, gateVars = null) => Object.assign(new Error(message), { gateCode, ...(gateVars ? { gateVars } : {}) });

function defaultGhExec(root, args) {
  // PR approval always runs through the maintainer's own authenticated `gh` CLI, not the bot wrapper.
  return execFileSync("gh", args, { cwd: root, env: humanGhEnv(process.env), encoding: "utf8", timeout: 15_000, maxBuffer: 16 * 1024 * 1024 }).trim();
}

const MAX_PR_FILES_API = 3000;
const VALID_PR_FILE_STATUSES = new Set(["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"]);

function encodeContentsPath(filePath) {
  return normalizeRepoPath(filePath).split("/").map(encodeURIComponent).join("/");
}

function parsePrFilesOutput(prNum, raw) {
  const text = String(raw ?? "").trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR file list could not be parsed: ${firstLine(e)}`);
    }
    if (!Array.isArray(parsed)) {
      throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR file list was not an array`);
    }
    if (parsed.length > 0 && Array.isArray(parsed[0])) {
      if (!parsed.every(Array.isArray)) {
        throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR file list pages were invalid`);
      }
      return parsed.flat();
    }
    return parsed;
  }
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  try {
    return lines.map((line) => JSON.parse(line));
  } catch (e) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR file list could not be parsed: ${firstLine(e)}`);
  }
}

function validatePrFileEntries(prNum, files, changedFiles) {
  if (!Number.isSafeInteger(changedFiles) || changedFiles < 0) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR changedFiles count is missing or invalid`);
  }
  if (changedFiles >= MAX_PR_FILES_API || files.length >= MAX_PR_FILES_API) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR file list was truncated (${files.length} files read)`);
  }
  const distinctNames = new Set();
  for (const f of files) {
    if (!f || typeof f !== "object" || typeof f.filename !== "string" || !normalizeRepoPath(f.filename)) {
      throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR file list entry was invalid`);
    }
    if (typeof f.status !== "string" || !VALID_PR_FILE_STATUSES.has(f.status)) {
      throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR file ${f.filename} has invalid status ${JSON.stringify(f.status)}`);
    }
    if (f.status === "renamed" && (typeof f.previous_filename !== "string" || !normalizeRepoPath(f.previous_filename))) {
      throw gateError("core-contract", `PR #${prNum} core-contract check failed: renamed entry ${f.filename} has no previous_filename`);
    }
    distinctNames.add(normalizeRepoPath(f.filename));
  }
  if (files.length !== changedFiles || distinctNames.size !== changedFiles) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR file list count mismatch (${distinctNames.size} distinct / ${files.length} read vs ${changedFiles} changedFiles)`);
  }
}

function readPrFiles(prNum, slug, changedFiles, ghExec) {
  let raw;
  try {
    raw = ghExec([
      "api",
      `repos/${slug}/pulls/${prNum}/files?per_page=100`,
      "--paginate",
      "--jq",
      ".[] | {filename, status, previous_filename} | @json",
    ]);
  } catch (e) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR file list could not be read: ${firstLine(e)}`);
  }
  const files = parsePrFilesOutput(prNum, raw);
  validatePrFileEntries(prNum, files, changedFiles);
  return files;
}

function recheckPrHeadAndBase(prNum, slug, expectedHead, expectedBaseOid, ghExec) {
  let after;
  try {
    after = JSON.parse(ghExec(["pr", "view", String(prNum), "-R", slug, "--json", "headRefOid,baseRefOid"]));
  } catch (e) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR head/base could not be re-verified: ${firstLine(e)}`);
  }
  if (after?.headRefOid !== expectedHead) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR head moved during check (${after?.headRefOid} !== ${expectedHead})`);
  }
  if (after?.baseRefOid !== expectedBaseOid) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR base moved during check (${after?.baseRefOid} !== ${expectedBaseOid})`);
  }
}

function readMergeBase(prNum, slug, baseOid, head, ghExec) {
  let out;
  try {
    out = ghExec(["api", `repos/${slug}/compare/${baseOid}...${head}`, "--jq", ".merge_base_commit.sha"]);
  } catch (e) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: merge base could not be read: ${firstLine(e)}`);
  }
  const sha = String(out || "").trim();
  if (!FULL_SHA.test(sha)) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: merge base SHA was invalid (${JSON.stringify(sha)})`);
  }
  return sha;
}

function readFileAtRef(prNum, slug, filePath, ref, ghExec) {
  let out;
  try {
    out = ghExec(["api", "-H", "Accept: application/vnd.github.raw", `repos/${slug}/contents/${encodeContentsPath(filePath)}?ref=${ref}`]);
  } catch (e) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: could not read ${filePath} at ${shortSha(ref)}: ${firstLine(e)}`);
  }
  if (typeof out !== "string") {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: missing content for ${filePath} at ${shortSha(ref)}`);
  }
  return out;
}

function readCoreContractsFromBase({ root, dir, defaultBranch, prNum }) {
  let layer;
  try {
    layer = repoLayer(root, dir, { fromBase: true, strict: true, branch: defaultBranch });
  } catch (e) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: ${firstLine(e)}`);
  }
  const renamed = applyRenamedKeys(layer.raw);
  const home = validateHomeFile(renamed.raw, { home: "repo", label: layer.file });
  if (home.errors.length > 0) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: invalid repository config at ${layer.file}: ${home.errors[0]}`);
  }
  const cc = renamed.raw.coreContracts;
  return {
    paths: Array.isArray(cc?.paths) ? cc.paths : [],
    tests: Array.isArray(cc?.tests) ? cc.tests : [],
  };
}

function assertNoCoreContractChanges({ prNum, slug, root, dir, defaultBranch, baseOid, head, changedFiles, ghExec }) {
  const { paths, tests } = readCoreContractsFromBase({ root, dir, defaultBranch, prNum });
  if (!FULL_SHA.test(String(baseOid || ""))) {
    throw gateError("core-contract", `PR #${prNum} core-contract check failed: PR baseRefOid is missing or invalid`);
  }
  const files = readPrFiles(prNum, slug, changedFiles, ghExec);
  recheckPrHeadAndBase(prNum, slug, head, baseOid, ghExec);
  const testEntries = files.filter((f) => {
    if (f.status === "added" || f.status === "copied") return false;
    const basePath = f.status === "renamed" ? f.previous_filename : f.filename;
    return isContractTestFile(basePath, tests);
  });

  const baseText = {};
  const headText = {};
  if (testEntries.length > 0) {
    const mergeBase = readMergeBase(prNum, slug, baseOid, head, ghExec);
    for (const f of testEntries) {
      const basePath = normalizeRepoPath(f.status === "renamed" ? f.previous_filename : f.filename);
      if (!Object.hasOwn(baseText, basePath)) {
        baseText[basePath] = readFileAtRef(prNum, slug, basePath, mergeBase, ghExec);
      }
      if (f.status !== "removed" && f.status !== "renamed") {
        const headPath = normalizeRepoPath(f.filename);
        if (!Object.hasOwn(headText, headPath)) {
          headText[headPath] = readFileAtRef(prNum, slug, headPath, head, ghExec);
        }
      }
    }
  }

  const changes = contractChanges({ files, baseText, headText, paths, tests });
  if (changes.length > 0) {
    const summary = changes
      .map((c) => (c.kind === "file" ? c.file : `${c.file} (${c.name})`))
      .join(", ");
    throw gateError("core-contract", `PR #${prNum} changes a core contract: ${summary}`);
  }
}

function runReportedAt(run) {
  const t = run?.times;
  return t?.reported || t?.ended || t?.published || t?.recorded || t?.admitted || null;
}

function isMatchingVerifierComment(c, { runId, head, maintainers }) {
  if (!c?.body) return false;
  if (!c.bot && !isMaintainer(c.login, maintainers)) return false;
  const { report } = extractReport(c.body, { lenient: true });
  return report?.run === runId && report?.role === "verifier" && report?.status === "pass" && report?.head === head;
}

function verifierReportForProof({ prNum, head, proof, allRuns, snap, maintainers }) {
  const verifierRun = (allRuns || []).find((r) => r?.run === proof.run);
  const runTime = runReportedAt(verifierRun);
  if (typeof verifierRun?.delivery?.text === "string" && verifierRun.delivery.text.trim()) {
    return { text: verifierRun.delivery.text, verifiedAt: runTime };
  }
  const comments = snap?.prs?.find((p) => p.number === prNum)?.comments || [];
  const match = comments.find((c) => isMatchingVerifierComment(c, { runId: proof.run, head, maintainers }));
  if (match) return { text: match.body, verifiedAt: runTime || match.at || null };
  return { text: "", verifiedAt: runTime };
}

function changeRequestError(prNum, review) {
  if (review?.login && review?.commit) {
    const short = shortSha(review.commit);
    return gateError("changes-requested", `PR #${prNum} has unresolved change request by ${review.login} on ${short}`, { reviewer: review.login, head: short });
  }
  return gateError("changes-requested", `PR #${prNum} has unresolved change requests`);
}

function assertNoBlockingChangeRequests({ prNum, slug, head, reviewDecision, reviews, maintainers, proof, allRuns, snap, ghExec }) {
  const active = activeChangeRequests(reviews);
  const onCurrentOrUnknown = active.filter((r) => !r.commit || r.commit === head);
  if (onCurrentOrUnknown.length) throw changeRequestError(prNum, onCurrentOrUnknown.at(-1));

  const nonMaintainer = active.filter((r) => r.bot || !isMaintainer(r.login, maintainers));
  if (nonMaintainer.length) throw changeRequestError(prNum, nonMaintainer.at(-1));

  if (!active.length) {
    if (reviewDecision === "CHANGES_REQUESTED") throw changeRequestError(prNum, null);
    return;
  }

  const { text: verifierText, verifiedAt } = verifierReportForProof({ prNum, head, proof, allRuns, snap, maintainers });
  const commitCounts = new Map();
  for (const r of active) commitCounts.set(r.commit, (commitCounts.get(r.commit) ?? 0) + 1);
  let designAcceptedAt;
  const getDesignAcceptedAt = () => {
    if (designAcceptedAt === undefined) designAcceptedAt = liveDesignAcceptedAt(prNum, slug, maintainers, ghExec);
    return designAcceptedAt;
  };

  for (const r of [...active].reverse()) {
    if (reviewRespectedByVerifier(r, verifierText, verifiedAt, { allowCommitMatch: commitCounts.get(r.commit) === 1 })) continue;
    const submittedMs = Date.parse(r.submittedAt ?? "");
    if (!Number.isFinite(submittedMs)) throw changeRequestError(prNum, r);
    const acceptedAt = getDesignAcceptedAt();
    const acceptedMs = Date.parse(acceptedAt ?? "");
    if (Number.isFinite(acceptedMs) && acceptedMs > submittedMs) continue;
    throw changeRequestError(prNum, r);
  }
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
    const allRuns = listRuns(st);
    proof = prApprovalProof(prNum, head, allRuns);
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
    const view = JSON.parse(ghExec(["pr", "view", String(prNum), "-R", slug, "--json", "state,headRefOid,isDraft,isCrossRepository,baseRefName,baseRefOid,mergeable,reviewDecision,labels,author,changedFiles"]));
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
    const reviews = livePrReviews(prNum, slug, ghExec);
    assertNoBlockingChangeRequests({ prNum, slug, head, reviewDecision: view.reviewDecision, reviews, maintainers, proof, allRuns, snap: readSnapOnce(), ghExec });
    // `reviewDecision` keeps an older commit's approval after a push, so the head's own reviews decide (as the merge gate does).
    if (approvedOnHead(reviews, head, maintainers)) throw gateError("already-approved", `PR #${prNum} is already APPROVED on head ${shortSha(head)}`);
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

    assertNoCoreContractChanges({ prNum, slug, root, dir, defaultBranch, baseOid: view.baseRefOid, head, changedFiles: view.changedFiles, ghExec });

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
          ...(e?.gateVars ? { vars: e.gateVars } : {}),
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

function pendingTarget(state, run, request) {
  const live = readRun(state, run);
  if (live?.permissions?.[request] === "pending") return { r: live, ask: live.asks?.[request] ?? null };
  const b = findBindingForPermission(state, run, request);
  if (b?.permissions?.[request] === "pending" && bindingHandle(b)) return { r: bindingRun(b), ask: b.asks?.[request] ?? null };
  return null;
}

// The fixture harness and the sources it bundles are trusted only when they equal the default branch: the commit the engine
// recorded in the state directory (readRepoBase: outside every checkout, so a worktree cannot move it), read from the primary
// checkout with `--no-replace-objects`. A browser verification entry alone cannot establish what a worker's script loads, and
// a change on a branch is not reviewed yet. Host-side runner scripts stay behind the core-contract gate (core-contracts.mjs).
// Fails closed: any error, a link, an extra or a missing file, or a changed byte gives false.
// The command, the source globs and the options are not fixed here: each `browser: true` verification entry declares them
// in `capture`, and they are read from the same recorded commit (`repoLayer` with `fromBase`), never from the worktree.

const blobId = (content, oidLength) => createHash(oidLength === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex");

const CAPTURE_SKIP = new Set([".git", ".apm", "node_modules"]);
const globPrefix = (glob) => {
  const parts = glob.split("/");
  const fixed = parts.findIndex((seg) => /[*?[\]{}()!]/.test(seg));
  return (fixed < 0 ? parts : parts.slice(0, fixed)).join("/");
};
const matchesSource = (file, globs) => globs.some((g) => path.matchesGlob(file, g));
const relatedToSource = (file, globs) =>
  globs.some((g) => {
    const pre = globPrefix(g);
    return !pre || file === pre || file.startsWith(`${pre}/`) || pre.startsWith(`${file}/`) || path.matchesGlob(file, g);
  });

// The files of the worktree that match a declared source glob. A link, or another non-regular entry, at or around a
// declared source throws: it could point outside the reviewed tree.
function worktreeFiles(root, globs) {
  const files = new Map();
  function visit(file, rel) {
    const stat = fs.lstatSync(file);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      for (const name of fs.readdirSync(file)) {
        if (!rel && CAPTURE_SKIP.has(name)) continue;
        visit(path.join(file, name), rel ? `${rel}/${name}` : name);
      }
    } else if (relatedToSource(rel, globs)) {
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("linked capture source");
      if (matchesSource(rel, globs)) files.set(rel, fs.readFileSync(file));
    }
  }
  visit(root, "");
  return files;
}

const CAPTURE_HEAD = /^(?:npm run [A-Za-z0-9:_-]+|node [A-Za-z0-9._/-]+|\.\/[A-Za-z0-9._/-]+)$/;
const CAPTURE_FLAG = /^--[a-z][a-z0-9-]*$/;

// The declarations of the recorded commit: { sha, git, captures } or null. Fails closed on a missing record, a transient
// or warned layer, a legacy file, a bad entry or any read error. An `npm run <script>` head also takes the script line of
// the base package.json as a head, so a repository that runs `node <file>` through the script can name either form.
// A declared source names a reviewed tree: never a skipped folder (the walks skip them, so a file there is not compared).
const safeGlob = (g) => typeof g === "string" && g !== "" && !g.startsWith("/") && !g.includes("\\") && !g.split("/").some((seg, i) => seg === ".." || seg === ".git" || (i === 0 && CAPTURE_SKIP.has(seg)));

// One declared `capture` as { command, sources, flags }, or null for anything that is not a well-formed declaration.
export function declaredCapture(entry) {
  const c = entry?.capture;
  if (entry?.browser !== true || !c || typeof c !== "object") return null;
  const flags = c.flags === undefined ? [] : c.flags;
  if (typeof c.command !== "string" || !CAPTURE_HEAD.test(c.command)) return null;
  if (!Array.isArray(c.sources) || !c.sources.length || !c.sources.every(safeGlob)) return null;
  if (!Array.isArray(flags) || !flags.every((f) => typeof f === "string" && CAPTURE_FLAG.test(f) && f !== "--out")) return null;
  return { command: c.command, sources: c.sources, flags };
}

// The `scripts` of package.json at the commit. A failed read throws: it is no absent manifest.
function baseScripts(git, sha) {
  const shown = git("show", `${sha}:package.json`);
  if (shown.status !== 0) throw new Error("unreadable package.json at the base commit");
  return JSON.parse(shown.stdout).scripts ?? {};
}

// The declarations of the verification list, or null when the list is invalid or any declared `capture` is malformed:
// one bad declaration gives no approval for another one of the same file.
function declarations(verification, git, sha) {
  if (validateValue({ verification }).errors.length || coherence({ verification }).length) return null;
  const declared = verification.filter((e) => e?.capture !== undefined).map(declaredCapture);
  if (declared.some((c) => !c)) return null;
  const scripts = declared.some((c) => c.command.startsWith("npm run ")) ? baseScripts(git, sha) : {};
  return declared.map((c) => {
    const script = /^npm run ([A-Za-z0-9:_-]+)$/.exec(c.command)?.[1];
    const line = script ? scripts[script] : undefined;
    const extra = typeof line === "string" && CAPTURE_HEAD.test(line) && !line.startsWith("npm ") ? [line] : [];
    return { ...c, script: script ?? null, heads: [c.command, ...extra], baseScript: line };
  });
}

function captureBase({ repo, state, defaultBranch }) {
  try {
    if (!repo || !state || !defaultBranch) return null;
    const recorded = readRepoBase(state);
    if (!recorded || recorded.branch !== defaultBranch) return null;
    const layer = repoLayer(repo, state, { fromBase: true });
    if (layer.transient || layer.warning || layer.warnings?.length || !Array.isArray(layer.raw?.verification)) return null;
    const git = (...args) => spawnSync("git", ["--no-replace-objects", "-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (git("cat-file", "-e", `${recorded.sha}^{commit}`).status !== 0) return null;
    const captures = declarations(layer.raw.verification, git, recorded.sha);
    return captures?.length ? { sha: recorded.sha, git, captures } : null;
  } catch (e) {
    ignore("an unreadable capture declaration: not reviewed", e);
    return null;
  }
}

function reviewedCapture(worktree, { sha, git }, globs, entries) {
  try {
    const listed = git("ls-tree", "-r", "-z", "--full-tree", sha);
    if (listed.status !== 0) return false;
    const base = new Map();
    for (const entry of listed.stdout.split("\0").filter(Boolean)) {
      const m = /^(\d{6}) (?:blob|commit|tree) ([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/s.exec(entry);
      if (!m) return false;
      const [, mode, oid, file] = m;
      if (CAPTURE_SKIP.has(file.split("/")[0]) || !relatedToSource(file, globs)) continue;
      if (!matchesSource(file, globs)) continue;
      if (mode !== "100644" && mode !== "100755") return false;
      base.set(file, oid);
    }
    const files = worktreeFiles(worktree, globs);
    if (base.size === 0 || files.size !== base.size || !entries.every((file) => base.has(file))) return false;
    for (const [file, oid] of base) {
      const content = files.get(file);
      if (!content || blobId(content, oid.length) !== oid) return false;
    }
    return true;
  } catch (e) {
    ignore("an unreadable capture source: not reviewed", e);
    return false;
  }
}

const CAPTURE_TAIL = /^(.*?)(?: (?:2>&1 )?\| tail (?:-\d{1,4}|-n \d{1,4}))?$/;

// Parses one fixture capture command against the declared captures: a declared script head, then each declared option at
// most once, then the built-in `--out .apm/tmp/<name>` and an optional fixed log filter (`2>&1 | tail -15`). Returns
// { out, capture, head } (the output directory or undefined, the declaration and the head that matched) or null for any
// other text, and for no declaration.
export function parseCapture(command, captures = []) {
  if (typeof command !== "string" || !Array.isArray(captures)) return null;
  const tokens = CAPTURE_TAIL.exec(command)?.[1]?.split(" ");
  if (!tokens) return null;
  for (const capture of captures) {
    for (const head of capture.heads ?? [capture.command]) {
      const parsed = parseAfterHead(tokens, head, capture.flags ?? []);
      if (parsed) return { out: parsed.out, capture, head };
    }
  }
  return null;
}

// The options after one head: { out } or null. An `npm run` head takes options only after `--`; a script head directly.
function parseAfterHead(tokens, head, flags) {
  const words = head.split(" ");
  if (words.some((w, i) => tokens[i] !== w)) return null;
  const npm = head.startsWith("npm run ");
  const open = !npm || tokens[words.length] === "--";
  const rest = tokens.slice(words.length + (npm && open ? 1 : 0));
  if (rest.length > 0 && !open) return null;
  const seen = new Set();
  let out;
  for (let i = 0; i < rest.length; i += 2) {
    const [name, value] = [rest[i], rest[i + 1]];
    if (seen.has(name) || value === undefined) return null;
    seen.add(name);
    if (name === "--out") {
      if (!/^\.apm\/tmp\/[a-zA-Z0-9_-]+$/.test(value)) return null;
      out = value;
    } else if (!flags.includes(name) || !/^(?:[a-z0-9][a-z0-9,-]*|""|'')$/.test(value)) return null;
  }
  return { out };
}

const headFile = (head) => (head.startsWith("./") ? head.slice(2) : head.split(" ")[1]);

// The files a capture runs, or null when the worktree may run something else. A declared `npm run` script must be the
// script of the default branch, with no lifecycle script around it, whichever head the command used. The script must run
// a file; a line that runs anything else runs unreviewed code. Each returned file must be one of the reviewed sources.
function captureEntries(root, { capture, head }) {
  const entries = head.startsWith("npm run ") ? [] : [headFile(head)];
  if (capture.script) {
    const line = capture.baseScript;
    if (typeof line !== "string" || !CAPTURE_HEAD.test(line) || line.startsWith("npm ")) return null;
    const { scripts } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    if (scripts?.[capture.script] !== line || scripts[`pre${capture.script}`] || scripts[`post${capture.script}`]) return null;
    entries.push(headFile(line));
  }
  return entries.every((file) => file && matchesSource(file, capture.sources)) ? entries : null;
}

function safeCapture(root, command, host) {
  const base = captureBase(host);
  const parsed = base && parseCapture(command, base.captures);
  if (!parsed || !path.isAbsolute(root) || fs.realpathSync(root) !== path.resolve(root)) return false;
  const out = path.join(root, parsed.out ?? ".apm/tmp/shots");
  for (const file of ["package.json", "scripts", ".apm", ".apm/tmp", "node_modules", ".npmrc"]) {
    const stat = fs.lstatSync(path.join(root, file), { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || (file === ".npmrc" && stat)) return false;
  }
  if (fs.lstatSync(out, { throwIfNoEntry: false })) return false;
  const entries = captureEntries(root, parsed);
  return Boolean(entries) && reviewedCapture(root, base, parsed.capture.sources, entries);
}

// Fails closed: an unreadable worktree or a throwing check is no eligible capture.
function eligibleCapture(engine, target, listed) {
  try {
    return eligibleCaptureUnsafe(engine, target, listed);
  } catch (e) {
    ignore("an unreadable capture request is not eligible", e);
    return false;
  }
}

function eligibleCaptureUnsafe(engine, target, listed) {
  const { r, ask } = target;
  if (!r.backend?.agentId || !r.provider || !WORKER_ALLOW_ROLES.includes(r.role) || !captureDecision(ask, ask?.subject)) return false;
  if (ask.provider && ask.provider !== r.provider) return false;
  if (typeof ask.subject !== "string" || (r.state && !["running", "waiting"].includes(r.state))) return false;
  return captureRequest(listed, toolsFor(r.provider).shell, ask.subject) &&
    captureDecision(freshDecision(engine, r, listed), ask.subject) &&
    safeCapture(r.cwd, ask.subject, { repo: engine.config.root, state: engine.dir, defaultBranch: hostContext(engine.config.root).defaultBranch });
}

function captureRequest(q, shellNames, subject) {
  if (!shellNames.includes(q?.name) || !q.input) return false;
  const { command, sandbox_permissions: sandbox } = q.input;
  if (Array.isArray(command)) {
    if (!command.every((word) => typeof word === "string" && /^\S+$/.test(word)) || command.join(" ") !== subject) return false;
  } else if (command !== subject) return false;
  if (Object.keys(q.input).some((key) => !["command", "description", "timeout", "sandbox_permissions", "justification", "timeout_ms"].includes(key)) ||
      (sandbox !== undefined && sandbox !== "require_escalated")) return false;
  return true;
}

function captureDecision(d, subject) {
  return Boolean(d?.subject && d.subject === subject && !d.held && !d.userAsk && !isQuestionAsk(d) &&
    typeof d.rule === "string" && !d.rule.startsWith("broker-error") && ["pending", "approve"].includes(d.decision ?? "pending"));
}

export const answerArgs = (rest) => rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--reason");

// The broker approves the bound supervisor's own command when the line is one valid standalone answer. It does not judge
// the worker action: answerPermissionGated does, so one worker request leaves one decision and no second card.
const ANSWER_LINE = /^apm-flow supervisor answer ([\w.:-]+) ([\w.:-]+) (?:allow|deny|ask) --reason (?!--)\S/;
export const validAnswerLine = (command) => typeof command === "string" && ANSWER_LINE.test(command);
export const ANSWER_USAGE = "supervisor answer <run> <request> allow|deny|ask --reason <text>";

// The run and request an answer line names, or null.
export const answerLineTarget = (command) => {
  const parts = typeof command === "string" ? /^apm-flow supervisor answer ([\w.:-]+) ([\w.:-]+) /.exec(command) : null;
  return parts ? { run: parts[1], request: parts[2] } : null;
};

// Whether a worker request is still waiting for an answer (a card for an answer line retires when it is not).
export function targetPending(dir, run, request) {
  return Boolean(pendingTarget(stateOf(dir), run, request));
}

// A request that is, or might be, a screen capture needs `eligibleCapture` before the supervisor may allow it. The gate
// fails closed. The arguments of a program count as data only for the short list below, whose programs do not run their
// arguments. Every other program (a runner, a wrapper the gate does not know, an interpreter) has all its words checked.
// A line of several commands is checked as a whole when one of them can run code, because one command can write the
// capture word and another can run it. Text the gate cannot read counts as a possible capture.
const CAPTURE_WORDS = /screen|capture|snapshot/i;
const DATA_PROGRAMS = new Set(["sed", "find", "rg", "cp", "mv", "rm", "mkdir", "touch", "ln", "chmod", "git", "gh", "grep", "cat", "ls", "head", "tail", "wc", "echo", "printf",
  "diff", "cut", "tr", "uniq", "stat", "file", "test", "[", "true", "false", "pwd", "cd", "jq", "tee", "sleep", "basename", "dirname", "realpath"]);
const FIND_EXEC = /^-(?:exec|execdir|ok|okdir)$/;
const hasCapture = (words) => words.some((w) => CAPTURE_WORDS.test(w));
const headOf = (w) => String(w[0] ?? "").split("/").pop();

// A `sed` script word the gate cannot prove harmless: a standalone `e` (the GNU `e` command, or the `e` flag of `s` with any
// delimiter, also after other flags such as `ge`). `-f` reads a script the gate cannot see. The test is loose on purpose: it
// only matters for a line that also names a capture word.
const SED_EXEC = /(?:^|[^A-Za-z0-9])[gpiImM0-9]*e(?:[^A-Za-z0-9]|$)/;
const sedRunsCode = (args) => args.some((a) => a === "-f" || /^-[A-Za-z]*f/.test(a) || a.startsWith("--file") || SED_EXEC.test(a.startsWith("-") ? a.replace(/^--?[A-Za-z-]*/, "") : a));

// Whether the arguments of a listed program are not data for it: `sed` with a script that can run a command, `find -exec`, `rg --pre`.
function runsItsArgs(head, args) {
  if (head === "find") return args.some((a) => FIND_EXEC.test(a));
  if (head === "rg") return args.some((a) => a.startsWith("--pre"));
  return head === "sed" && sedRunsCode(args);
}

// One run of a command (wrappers and `sh -c` strings already looked through): does a word name a capture that can run?
function runMightCapture(w) {
  const head = headOf(w);
  if (CAPTURE_WORDS.test(w[0] ?? "") || /[$`]/.test(w[0] ?? "")) return true;
  return (!DATA_PROGRAMS.has(head) || runsItsArgs(head, w.slice(1))) && hasCapture(w.slice(1));
}

const unreadableSimple = (s) => s.hasSubstitution || s.hasBrace || s.hasHeredoc || s.redirects.some((r) => /<</.test(r.op)) || s.words.length === 0;

function simpleMightCapture(s) {
  if (unreadableSimple(s)) return true;
  // Everything in front of the program the wrappers start: the wrapper words, options and `NAME=value` words (`./scripts/snapshot.sh` keeps its path here).
  const prefix = s.words.slice(0, s.words.length - wrapperChain(s.words).left.at(-1));
  const chain = wrapperChain(s.words).left.map((n) => s.words[s.words.length - n]);
  if (hasCapture(prefix) || hasCapture(chain) || chain.some((w) => /[$`]/.test(w)) || s.env.some((e) => CAPTURE_WORDS.test(e.value))) return true;
  if ((throughXargs(s.words) || wrapsCodeString(s.words)) && hasCapture(s.words)) return true;
  return runs(s.words).some(runMightCapture);
}

// Whether a simple command can run code that another word of the line supplies (stdin, a file the line writes, a variable).
const mightRunCode = (s) => runs(s.words).some((w) => !DATA_PROGRAMS.has(headOf(w)) || runsItsArgs(headOf(w), w.slice(1)));
const redirectsCapture = (s) => s.redirects.some((r) => r.target != null && CAPTURE_WORDS.test(r.target));

export function needsCaptureCheck(subject) {
  if (typeof subject !== "string" || subject.trim() === "") return true;
  const tree = parseCommand(subject);
  if (!tree) return true;
  const parts = simples(tree);
  if (parts.some(simpleMightCapture)) return true;
  if (parts.some((s) => mightRunCode(s) && redirectsCapture(s))) return true;
  return parts.length > 1 && CAPTURE_WORDS.test(subject) && parts.some(mightRunCode);
}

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

    target = pendingTarget(state, run, request);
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

    // The broker approved this command line without judging the worker action. A screen capture runs a script, so only an
    // eligible fixture capture may be allowed here; the maintainer decides every other one.
    if (answer === "allow" && needsCaptureCheck(target.ask?.subject)) {
      const current = pendingTarget(state, run, request);
      if (!current || agent.archived || current.r.backend?.agentId !== target.r.backend?.agentId || current.r.cwd !== target.r.cwd ||
          current.r.provider !== target.r.provider || current.ask?.subject !== target.ask?.subject ||
          !isAuthorizedAgent(dir, paseoAgentId) || !eligibleCapture(engine, current, listed)) {
        throw refuse("this request might be a screen capture (a program or script word names screen, capture or snapshot, or the text cannot be read) and is not an eligible fixture capture, or the request changed; the supervisor cannot allow it. The maintainer decides. Do not send allow again: deny with the fix, or answer ask");
      }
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
