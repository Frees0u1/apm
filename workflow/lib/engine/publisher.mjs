// The publisher (docs/architecture-v2/03 section 3.4): puts a reported run's report on GitHub with the bot identity.
// Workers never post their own reports. For each `reported` run the engine's publish step calls publish(run), which:
//   1. validates the report against the envelope (workflow/spec/report.schema.json, generated from report.mjs);
//   2. replaces the agent's block with the validated report plus the run id (a lenient block without `v` or `next` is
//      posted complete, so every strict reader parses it), checks the comment parses strictly, and posts the
//      `<!-- apm:report -->` comment on the PR (or the issue without one), unless a trusted report comment naming this
//      run is already there: a re-run never posts twice;
//   3. for a verifier report on a PR, syncs the verdict label for the PR's head (verdict.mjs);
//   2b. for a planner's `planned` report, posts it as the issue's plan comment (both the report and the plan marker
//      lead; plan.mjs) and gives the issue the plan's Size label when it has none; an issue the planner had blocked on
//      a question goes back to PendingPick (the maintainer answered it, and the plan is the answer's result);
//   3b. for an implementer or planner report of `needs-user` or `failed`, moves its open issue to Blocked
//      (states.md section 5) unless it is there already: a worker that stopped before claiming the issue left it in
//      PendingPick, where the engine would start it again and again;
//   4. archives the agent when the role's policy says so (ARCHIVE), and then removes its outbox folder.
// The engine then records `published`. Every GitHub write goes through the injected gh layer (github.mjs shape:
// issueItems, comment, json, gh, list); tests pass a fake.
import { makeGh } from "../github.mjs";
import { token as appToken } from "../identity.mjs";
import { extractReport, replaceBlock, reportComment, trustedReport, validateReport } from "../report.mjs";
import { repoSlug } from "../state.mjs";
import { STATES } from "../protocol.mjs";
import { syncVerdict } from "../verdict.mjs";
import { removeOutbox } from "./delivery.mjs";
import { issueSize, PLAN_FENCE, sizeLabel, sizesOf, extractPlan, planOptions, withPlanMarker } from "../plan.mjs";

// A GitHub comment holds at most 65,536 characters; longer details are trimmed, the block always stays.
export const COMMENT_MAX = 65_000;
// Statuses after which an issue waits for the maintainer in Blocked (states.md section 5).
const BLOCKS = ["needs-user", "failed"];

// The board's blocked-marker comment (shared/contracts.ts BLOCKED_TEMPLATE), with the engine's second marker line
// so the audit can tell an engine-written Blocked from a maintainer's: the board posts the same template for a
// human block, so content alone does not distinguish them. Both markers sit in the comment's leading run.
const ENGINE_BLOCKED_MARKER = "<!-- apm:engine-blocked -->";
const blockedCommentBody = (template, report) => {
  const filled = (template ||
    "<!-- apm:blocked -->\n**Reason**\n\n{reason}\n\n**Needed**\n\n{needed}\n")
    .replaceAll("{reason}", report.summary || report.status)
    .replaceAll("{needed}", report.needs || "A maintainer decision on how to continue.");
  return filled.replace("<!-- apm:blocked -->", `<!-- apm:blocked -->\n${ENGINE_BLOCKED_MARKER}`);
};

// When the agent is archived after its report is published: always for the read-only and one-shot roles; never for the
// implementer, whose session stays bound to the issue until it is merged or closed (implementers.mjs); for the others
// unless the report hands a question or a failure to someone (the maintainer may want to look at the agent).
export const ARCHIVE = { verifier: "always", reviewer: "always", implementer: "never", planner: "done", setup: "done" };
export const archiveAfterPublish = (role, status) => (ARCHIVE[role] === "always" ? true : ARCHIVE[role] === "done" ? !["needs-user", "failed"].includes(status) : false);

// The comment body: marker, details, then the block holding `report` (the validated report with its run id); details
// trimmed so the whole fits in one comment. A planner's plan is the comment's plan: it gets the plan marker, and its
// ```apm-plan block is kept whole when the details are trimmed.
export function commentBody(text, report) {
  const isPlan = report.role === "planner" && report.status === "planned";
  const body = isPlan ? withPlanMarker(reportComment(replaceBlock(String(text).replace(/^\s*<!-- apm:plan -->[ \t]*\n/, ""), report))) : reportComment(replaceBlock(text, report));
  if (body.length <= COMMENT_MAX) return body;
  let i = body.lastIndexOf("```apm-report");
  const plan = isPlan ? body.lastIndexOf("```" + PLAN_FENCE) : -1;
  if (plan >= 0 && plan < i) i = plan;
  const block = body.slice(i);
  const note = "\n\n… (details trimmed to fit one comment)\n\n";
  return body.slice(0, Math.max(0, COMMENT_MAX - block.length - note.length)) + note + block;
}

// Where a run's report goes: the PR when there is one, else the issue; null for a run with neither (setup).
export const targetOf = (run) => run.ref?.pr ?? run.result?.pr ?? run.ref?.issue ?? run.result?.issue ?? null;

// The gh layer with the bot identity: with `identity: app`, gh runs with the App's installation token in GH_TOKEN;
// otherwise it is the person's own gh login.
export async function botGh(config, root = config.root, { token = appToken, make = makeGh, env = process.env } = {}) {
  if (config.identity !== "app") return make(root);
  return make(root, { env: { ...env, GH_TOKEN: await token(repoSlug(root)) } });
}

// publisher({ config, gh, backends }) -> async (run) -> { published: true, target, comment, verdict, archived }.
// gh: the gh layer, or an async function returning it (resolved once, on the first report).
export function makePublisher({ config, gh, backends = {} }) {
  let ghP = null;
  const ghOf = () => (ghP ??= Promise.resolve(typeof gh === "function" ? gh() : gh));
  return async function publish(run) {
    const report = run.result;
    const errors = validateReport(report);
    if (errors.length) throw new Error(`run ${run.run}: invalid report: ${errors.join("; ")}`);
    const body = commentBody(run.delivery?.text || "", { ...report, run: run.run });
    const strict = extractReport(body);
    if (strict.errors.length) throw new Error(`run ${run.run}: the comment would not parse: ${strict.errors.join("; ")}`);
    const planned = run.role === "planner" && report.status === "planned" ? extractPlan(body, planOptions(config)) : null;
    if (planned && !planned.plan) throw new Error(`run ${run.run}: invalid plan: ${planned.errors.join("; ")}`);
    const target = targetOf(run);
    const out = { published: true, target, comment: null, verdict: null, archived: false };
    if (target) {
      const g = await ghOf();
      const posted = g.issueItems(target).some((i) => trustedReport(i, config) && extractReport(i.body, { lenient: true }).report?.run === run.run);
      if (!posted) g.comment(target, body);
      out.comment = posted ? "already posted" : "posted";
      const issue = run.ref?.issue ?? report.issue;
      if (planned && issue) {
        try {
          const i = g.json("api", `repos/{owner}/{repo}/issues/${issue}`);
          const label = sizeLabel(planned.plan.size, sizesOf(config));
          if (i?.state === "open" && label && (config.labels || []).some((l) => l.group === "size") && !issueSize(i, config)) {
            g.setState(issue, sizesOf(config), label);
            out.size = label;
          }
          if (i?.state === "open" && (i.labels || []).some((l) => (l.name ?? l) === "Blocked")) {
            g.setState(issue, STATES, "PendingPick");
            out.state = "PendingPick";
          }
        } catch (e) {
          out.stateError = String(e?.stderr || e?.message || e).trim().split("\n")[0];
        }
      }
      if (BLOCKS.includes(report.status) && ["implementer", "planner"].includes(run.role) && issue) {
        try {
          const i = g.json("api", `repos/{owner}/{repo}/issues/${issue}`);
          if (i?.state === "open" && !(i.labels || []).some((l) => (l.name ?? l) === "Blocked")) {
            g.setState(issue, STATES, "Blocked");
            out.state = "Blocked";
            // Mark the Blocked period the engine opened, so the audit's quota restore can tell it from a
            // maintainer's block and does not treat its own marker as a reason to keep the label.
            try {
              g.comment(issue, blockedCommentBody(config.board?.blockedTemplate, report));
              out.blockedComment = "posted";
            } catch (e) {
              out.blockedCommentError = String(e?.stderr || e?.message || e).trim().split("\n")[0];
            }
          }
        } catch (e) {
          out.stateError = String(e?.stderr || e?.message || e).trim().split("\n")[0];
        }
      }
      const pr = run.ref?.pr ?? report.pr;
      if (run.role === "verifier" && pr) {
        try {
          const v = syncVerdict(g, config, pr);
          out.verdict = v ? v.label : null;
        } catch (e) {
          out.verdictError = String(e?.stderr || e?.message || e).trim().split("\n")[0];
        }
      }
    }
    const backend = backends[run.backend?.kind];
    if (run.role === "implementer") {
      removeOutbox(run);
    } else if (backend && run.backend?.agentId && archiveAfterPublish(run.role, report.status)) {
      try {
        await backend.archive(run.backend);
        out.archived = true;
        removeOutbox(run);
      } catch (e) {
        out.archiveError = String(e?.message || e).split("\n")[0];
      }
    }
    return out;
  };
}
