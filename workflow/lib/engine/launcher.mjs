// The launcher (03 section 3.3): what an admitted job runs with. It builds the role's prompt (with the report contract,
// spike S3), chooses the worktree and the title; tick.mjs launch() hands that to the backend's create(). And
// `apm-flow start`: a maintainer's request, written to the engine's job queue; the engine admits and starts it on its
// next tick, so every start goes through admit() and this launcher.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { KIT_ROOT } from "../config.mjs";
import { branchFor } from "../protocol.mjs";
import { reportSchema, ROUTES } from "../report.mjs";
import { jobProblems } from "./admit.mjs";
import { workspaceTitle } from "./backend.mjs";
import { outboxRel } from "./delivery.mjs";
import { readSnapshot } from "./snapshot.mjs";
import { enqueueJobs, readQueue } from "./tick.mjs";

// The roles `apm-flow start` can ask for, and what its <n> names for each. Only roles with a report envelope (ROUTES):
// the engine could not collect any other role's report.
export const START_ROLES = ["implementer", "planner", "verifier", "lander"];
const ON_PR = ["verifier", "lander"];

const usage = (message) => Object.assign(new Error(message), { code: "USAGE" });
const target = (job) => (job.pr ? `PR #${job.pr}${job.issue ? ` (issue #${job.issue})` : ""}` : `issue #${job.issue}`);
export const describeJob = (job) => `${job.role}${job.phase && job.phase !== "implement" ? ` (${job.phase})` : ""} for ${target(job)}${job.provider ? ` on ${job.provider}` : ""}`;

// The issue an agent PR belongs to, from its branch (`<branchPrefix><n>`) in the snapshot.
export function issueOfPr(snap, pr, branchPrefix = "agent/issue-") {
  const head = snap?.prs?.find((p) => p.number === pr)?.headRefName ?? "";
  const n = head.startsWith(branchPrefix) ? Number(head.slice(branchPrefix.length)) : NaN;
  return Number.isInteger(n) && n > 0 ? n : null;
}

// `apm-flow start <role> <n>` -> the job. <n> is the issue for implementer and planner, the PR for the PR roles; an
// implementer with a PR is a revise. Throws { code: "USAGE" }.
export function startJob({ role, target: n = null, issue = null, pr = null, phase = null, provider = null, model = null, effort = null, force = false, by = null, snapshot = null, branchPrefix = "agent/issue-" }) {
  if (!START_ROLES.includes(role)) throw usage(`role is one of ${START_ROLES.join(", ")}`);
  if (n != null) {
    if (!/^#?\d+$/.test(String(n))) throw usage(`<n> is a number, not ${n}`);
    const num = Number(String(n).replace("#", ""));
    if (ON_PR.includes(role)) pr ??= num;
    else issue ??= num;
  }
  if (pr && !issue) issue = issueOfPr(snapshot, pr, branchPrefix);
  if (role === "implementer") phase ??= pr ? "revise" : "implement";
  if (role === "implementer" && !["implement", "revise"].includes(phase)) throw usage("an implementer's phase is implement or revise");
  if (phase === "revise" && !pr) throw usage("a revise needs --pr <n>");
  const job = { role, issue: issue ?? null, pr: pr ?? null, ...(phase ? { phase } : {}), provider, model, effort, force: Boolean(force), cause: `start${by ? `:${by}` : ""}` };
  const problems = jobProblems(job);
  if (problems.length) throw usage(problems.join("; "));
  return job;
}

// Queues the job for the engine. { added, job, queue }.
export function queueStart(dir, job, now = Date.now()) {
  const before = readQueue(dir).length;
  const queue = enqueueJobs(dir, [job], now);
  return { added: queue.length > before, job, queue: queue.length };
}

// The worktree a job runs in, in the backend's terms (Paseo's agents.create `worktree`). One worktree per issue (or per
// PR without an issue), keyed by `key`: the backend reuses the live workspace of an earlier run with that key, so an
// implementer, its verifier and its lander share one checkout instead of a new worktree each.
//   a PR:                     { mode: "checkout-pr", prNumber }
//   the issue branch exists:  { mode: "checkout-branch", branch }
//   otherwise:                { mode: "branch-off", newBranch }   (a new implementation)
export function worktreeFor(job, config, { branchExists = () => false } = {}) {
  const key = job.issue ? `issue-${job.issue}` : `pr-${job.pr}`;
  if (job.pr) return { key, spec: { mode: "checkout-pr", prNumber: job.pr } };
  const branch = branchFor(config.branchPrefix, job.issue);
  return { key, spec: branchExists(branch) ? { mode: "checkout-branch", branch } : { mode: "branch-off", newBranch: branch } };
}

// Whether the branch exists here or on origin (git in the primary checkout).
export function gitBranchExists(root) {
  return (branch) => {
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    try {
      if (git("branch", "--list", branch)) return true;
      return Boolean(git("ls-remote", "--heads", "origin", branch));
    } catch {
      return false;
    }
  };
}

// The verifier's fixed rules: the body of agents/apm-verifier.md, without its front matter.
export function verifierRules(file = path.join(KIT_ROOT, "..", "agents", "apm-verifier.md")) {
  try {
    return fs.readFileSync(file, "utf8").replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  } catch {
    return "You are the verifier for one pull request. Read only: no edits, commits, pushes, GitHub comments or label changes.";
  }
}

// The maintainer's approval of the PR's current head, from the snapshot: { by, sha } or null.
export function approvalOf(pr, maintainers = []) {
  if (!pr?.headRefOid) return null;
  const ok = (pr.reviewItems || []).filter((r) => r.approved && r.commit === pr.headRefOid && (!maintainers.length || maintainers.includes(r.login)));
  return ok.length ? { by: ok.at(-1).login, sha: pr.headRefOid } : null;
}

// The lander's whole job, in the prompt: landing only merges and cleans up (05 section 5.4). Deploy is a separate
// flow.
function landTask(job, config, snap) {
  const pr = snap?.prs?.find((p) => p.number === job.pr) ?? null;
  const branch = pr?.headRefName || (job.issue ? branchFor(config.branchPrefix, job.issue) : "the PR's head branch");
  const base = pr?.baseRefName || snap?.defaultBranch || "the default branch";
  const ok = approvalOf(pr, config.maintainers);
  const lock = `apm-flow merge-lock release --pr ${job.pr}`;
  const intro = job.escalated
    ? `You are the escalated lander for ${target(job)}, running on the implementer's model to handle a large rebase. Landing only merges and cleans up; deploying is a separate flow.`
    : `You are the lander for ${target(job)}. Landing only merges and cleans up; deploying is a separate flow.`;
  const rebaseStep = job.escalated
    ? `4. If origin/${base} moved, \`git rebase origin/${base}\`. You are already running on the implementer's model, so you may resolve more than 5 mechanical conflicts where both sides can be kept and nothing else changes (do not hand back \`escalate\` for file count alone); if any conflict needs a behavioral decision, \`git rebase --abort\`, run \`${lock}\`, and hand back \`needs-user\`. Never run the test suite. A change beyond the rebase is not merged: push it with a lease, post \`<!-- apm:awaiting-approval -->\` listing it, and hand back \`awaiting-approval\`.`
    : `4. If origin/${base} moved, \`git rebase origin/${base}\`. If more than 5 files conflict, do not resolve them: \`git rebase --abort\`, run \`${lock}\`, and hand back \`escalate\` listing the conflicted file count and paths in your details/summary so the engine automatically starts an escalated lander on the implementer's model. Otherwise resolve a conflict only when both sides can be kept and nothing else changes; if it needs a decision, \`git rebase --abort\`, run \`${lock}\`, and hand back \`needs-user\`. Never run the test suite. A change beyond the rebase is not merged: push it with a lease, post \`<!-- apm:awaiting-approval -->\` listing it, and hand back \`awaiting-approval\`.`;
  if (job.ciResume) {
    const head = job.ciResume.head;
    const outcomeLine = job.ciResume.outcome === "fail"
      ? `The checks on that head are red. That is a change beyond the rebase: read the failed run (\`gh run view <run id> --log-failed\`), fix the cause, push with \`git push --force-with-lease=${branch}:${head} origin HEAD:${branch}\`, restore the maintainer's review request, post \`<!-- apm:awaiting-approval -->\` listing the change, and hand back \`awaiting-approval\`. Do not merge.`
      : `The checks on that head are green (or the repository has none). Re-read \`gh pr checks ${job.pr}\` once: still green means merge with \`gh pr merge ${job.pr} --squash --match-head-commit ${head}\` (no \`--delete-branch\`); turned red means treat it as the red case in the step above on a fresh run — fix nothing here, hand back \`awaiting-approval\` after posting it; still running means end again with a \`waiting-ci\` report naming the same head.`;
    return [
      `You are the continuation lander for ${target(job)}. A previous lander verified the maintainer approval, rebased, pushed the rebased head ${head} and parked the landing for CI; the engine resumed you now that the checks on that head are terminal. Landing only merges and cleans up; deploying is a separate flow.`,
      `${ok?.by || "A maintainer"} approved PR #${job.pr}${ok ? ` at ${ok.sha}` : ""}; that approval covers that commit plus its mechanical rebase, so it covers the parked head below.`,
      "",
      `1. You are in this ${job.issue ? "issue" : "PR"}'s worktree. \`git status --porcelain\` must print nothing. \`git fetch origin\`, then \`git reset --hard origin/${branch}\`. The head must still be ${head}: if it moved, someone else pushed — post \`<!-- apm:awaiting-approval -->\` for the new head and hand back \`awaiting-approval\` without merging.`,
      `2. \`apm-flow merge-lock acquire --pr ${job.pr}\`. Exit 3: hand back \`failed\`. From here on, run \`${lock}\` whenever this run ends, merged or not.`,
      `3. ${outcomeLine}`,
      `4. After a merge, clean up: \`git push origin --delete ${branch}\` if the branch is still there${job.issue ? `; close issue #${job.issue} if the merge did not, then remove its state label` : ""}. Leave the worktree and the agents to the engine.`,
      `5. \`${lock}\`, then hand back \`done\`.`,
    ];
  }
  return [
    intro,
    // Said plainly, so a provider's permission check sees who authorized the merge (landing.md).
    `${ok?.by || "A maintainer"} approved PR #${job.pr}${ok ? ` at ${ok.sha}` : ""}; that approval authorizes you to merge it.`,
    "",
    `1. You are in this ${job.issue ? "issue" : "PR"}'s worktree, which may be behind the PR. \`git status --porcelain\` must print nothing. \`git fetch origin\`, then \`git reset --hard origin/${branch}\`.`,
    `2. Check the approval: origin/${branch} is a commit a maintainer approved (an Approve review on that commit, or a maintainer's \`/approve\` newer than it), and no maintainer asked for a change after it. Otherwise do not merge: hand back \`awaiting-approval\` when the head moved, else \`needs-user\`.`,
    `3. \`apm-flow merge-lock acquire --pr ${job.pr}\`. Exit 3: hand back \`failed\`. From here on, run \`${lock}\` whenever this run ends, merged or not.`,
    rebaseStep,
    `5. If the rebase moved the head, \`git push --force-with-lease=${branch}:<approved commit> origin HEAD:${branch}\`. Read \`gh pr checks ${job.pr}\` once; never run \`apm-flow ci\` and never wait or poll. Green (or no checks): merge in step 6. A failed check is a change beyond the rebase (fix, push, hand back \`awaiting-approval\`). Still running: release the lock (step 7's command) and end with a \`waiting-ci\` report naming the pushed head in \"head\" — the engine parks the landing with no agent running and starts a continuation lander when the checks on that head turn terminal, which then merges or treats a failure as a change beyond the rebase. A pushed rebase that cannot merge: post \`<!-- apm:awaiting-approval -->\` and hand back \`awaiting-approval\`.`,
    `6. Merge with \`gh pr merge ${job.pr} --squash --match-head-commit <head>\` (no \`--delete-branch\`), then clean up: \`git push origin --delete ${branch}\` if the branch is still there${job.issue ? `; close issue #${job.issue} if the merge did not, then remove its state label` : ""}. Leave the worktree and the agents to the engine.`,
    `7. \`${lock}\`, then hand back \`done\`.`,
  ];
}

// What the job's role does, in the prompt's first lines.
function task(job, config, snap) {
  const branch = job.issue ? branchFor(config.branchPrefix, job.issue) : null;
  switch (job.role) {
    case "implementer":
      return [
        `Use the apm-work-issue skill and run its "${job.phase ?? "implement"}" phase for ${target(job)}.`,
        `You are in this issue's worktree${branch ? ` on branch ${branch}` : ""}. Do not switch the branch of the primary checkout.`,
      ];
    case "lander":
      return landTask(job, config, snap);
    case "verifier":
      return [verifierRules(), "", `Verify ${target(job)}. You are in this ${job.issue ? "issue" : "PR"}'s worktree, which may be behind the PR: pin the head as the rules say (\`git fetch origin\`, then check out the PR head).`];
    case "planner":
      return [`Plan issue #${job.issue}: read the issue, every maintainer comment and the code it touches. Create one child issue per piece that fits a single PR (clear title, acceptance criteria, \`Depends on #<n>\` only for real dependencies, its Size label, \`Backlog\` — or \`PendingPick\` when the maintainer asked for the whole tracker now; children needing interaction design share one design draft). Edit this issue's body into a tracker: a checklist \`- [ ] #<child>\` per child in dependency order, with the acceptance criteria of the whole. Start no worker: the engine starts ready children. Report \`planned\`, or \`needs-user\` with one question when the scope is the maintainer's to decide.`];
    default:
      throw new Error(`the engine has no report envelope for the ${job.role} role`);
  }
}

// The report contract (spike S3, 03 section 3.4): the schema in the prompt for every provider, the run id and the
// outbox. The engine reads the last apm-report block of the final message, then the outbox file, and re-asks when
// neither holds a valid report.
export function reportContract(job, run) {
  if (!ROUTES[job.role]) throw new Error(`the engine has no report envelope for the ${job.role} role`);
  return [
    "## Your report",
    "",
    "Do not post your report on GitHub and do not set verdict labels: the engine collects your report and publishes it with the bot identity.",
    `Your final message ends with exactly one \`\`\`apm-report fenced JSON block, nothing after it (workflow/spec/report.md). Set "run": "${run}", "role": "${job.role}", "issue": ${job.issue ?? "null"}, "pr": ${job.pr ?? "null"}; status is one of ${Object.keys(ROUTES[job.role]).join(", ")}. Text above the block is the details for the GitHub trail.`,
    "The block follows this JSON Schema:",
    "",
    "```json",
    JSON.stringify(reportSchema()),
    "```",
    "",
    `If the details are too long for a message, or you have artifacts (screenshots, logs), write the whole report (details, then the block) to \`${outboxRel(run)}\` in your worktree and put the artifacts next to it. Do not commit that folder.`,
  ].join("\n");
}

// The role's envelope as Paseo's outputSchema. Codex is the only provider that enforces one (spike S3; the backend
// drops it for the others). Its strict mode needs every property required and no conditional keywords, so this is the
// role's envelope flattened: one role, its statuses, run fixed.
export function codexOutputSchema(job, run) {
  const routes = ROUTES[job.role];
  const nullable = (type) => ({ type: [type, "null"] });
  const properties = {
    v: { type: "integer", enum: [1] },
    role: { type: "string", enum: [job.role] },
    issue: nullable("integer"),
    pr: nullable("integer"),
    status: { type: "string", enum: Object.keys(routes) },
    next: { type: "string", enum: [...new Set(Object.values(routes).map((r) => r.next))] },
    needs: nullable("string"),
    summary: { type: "string" },
    run: job.role === "implementer" ? { type: "string" } : { type: "string", enum: [run] },
    ...(job.role === "verifier" || job.role === "lander" ? { head: nullable("string") } : {}),
  };
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

// The prompt for an admitted job's run.
export function rolePrompt(job, run, config, snap = null) {
  return [...task(job, config, snap), "", "Run every git, gh and apm-flow command as its own shell call, never chained with &&, ; or |.", "", reportContract(job, run)].join("\n");
}

// The launcher the engine host plugs into the engine: { backend, build(job, decision, run) }. deps: branchExists
// (default: git in config.root), snapshot() (default: the engine's cached snapshot, for the title).
export function createLauncher(config, dir, { backend = "paseo", branchExists = gitBranchExists(config.root), snapshot = () => readSnapshot(dir) } = {}) {
  return {
    backend,
    build(job, decision, run) {
      const snap = snapshot();
      const item = (job.pr && snap?.prs?.find((p) => p.number === job.pr)) || (job.issue && snap?.issues?.find((i) => i.number === job.issue)) || null;
      const wt = worktreeFor(job, config, { branchExists });
      return {
        prompt: rolePrompt({ ...job, phase: decision.job?.phase ?? job.phase }, run.run, config, snap),
        cwd: config.root,
        title: item?.title ?? "",
        workspaceTitle: workspaceTitle({ issue: job.issue, pr: job.pr, title: item?.title ?? "" }),
        worktree: wt.spec,
        worktreeKey: wt.key,
        outputSchema: codexOutputSchema(job, run.run),
      };
    },
  };
}
