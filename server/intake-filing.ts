// Filing and applying (docs/design.md sections 6.4 and 6.6): create the issue from the confirmed draft, and apply a
// change from the agent's chat to the filed issue.
import type { PaseoAgentHandle } from "@getpaseo/client";
import {
  buildBody, changeLine, createLabels, draftRecheck, issueTypeOf, labelConflictProblem, parseAnswer, patchLabels, stripMarkers, SUGGESTED_GROUPS, typeDiscrepancyOf,
  type Answer,
} from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import { firstLine } from "../shared/helpers.mjs";
import { labelNames } from "../shared/queue-order.mjs";
import type { IntakeAgent } from "./intake-agent.ts";
import { NOT_APPLIED, USED_TOOL, type IntakeContext, type Outcome, type RequestMeta } from "./intake-context.ts";
import type { FiledIssue } from "./intake-github.ts";

export function createIntakeFiling(ctx: IntakeContext, agent: IntakeAgent) {
  const { deps, log, setRow, setSynced, save, tell, card, note } = ctx;
  const { findFiled, similar, getIssue, patch, closeIssue, observeType } = ctx.github;
  const { fail, readTurn, usedTool, textOf } = agent;

  async function file(h: PaseoAgentHandle, meta: RequestMeta, answer: Answer, turnId: string | null) {
    const failFile = async (e: unknown) => {
      meta.filing = false;
      meta.fileError = `GitHub: ${firstLine(e)}`;
      await save(h, meta).catch((err) => ignore("the row still shows the filing error from memory; the next save retries", err));
      setRow(meta, h.id);
      return tell({
        title: "Couldn't file your request", body: `${meta.fileError}. Your words are kept.`, key: `${meta.id}:${meta.attempt}:github`,
        open: { type: "screen", screenId: "apm", params: { requests: "1" } }, data: { requestId: meta.id, requests: "1" },
      });
    };
    let workflow: Awaited<ReturnType<typeof deps.workflow>>;
    let formats: Awaited<ReturnType<typeof deps.formats>>;
    try {
      [workflow, formats] = await Promise.all([deps.workflow(meta.repo), deps.formats(meta.repo)]);
    } catch (e) {
      return failFile(e);
    }
    const prevState = meta.draftState;
    const prevType = meta.draftType;
    const state = workflow.intake.state;
    const title = stripMarkers(answer.title).trim();
    // Stored before the create, so a failed create can be retried without a new agent.
    meta.draft = answer;
    meta.draftTurnId = turnId;
    meta.filing = true;
    delete meta.fileError;
    delete meta.reviseError;
    await save(h, meta);
    let issue: FiledIssue | null;
    const requestedType = issueTypeOf(workflow.issueTypes, answer.type, formats.formats.find((f) => f.name === answer.type)?.type ?? null);
    try {
      issue = await findFiled(meta);
      if (!issue) {
        const recheck = draftRecheck({ type: prevType, state: prevState }, { type: requestedType, state }, answer.labels, workflow.labels);
        if (recheck) {
          meta.draft = { ...answer, labels: recheck.labels };
          meta.draftType = recheck.type;
          meta.draftState = recheck.state;
          meta.filing = false;
          return fail(h, meta, recheck.text, turnId);
        }
        meta.draftType = requestedType;
        meta.draftState = state;
        const payload = { title, body: buildBody(answer.body, meta.text, meta.id), labels: createLabels(state, answer.labels), ...(requestedType ? { type: requestedType } : {}) };
        issue = JSON.parse(await deps.gh(["api", "-X", "POST", `repos/${meta.repo}/issues`, "--input", "-"], JSON.stringify(payload)));
      }
    } catch (e) {
      return failFile(e);
    }
    const n = issue!;
    meta.filing = false;
    const resolvedType = await observeType(meta.repo, n.number, n, workflow.issueTypes);
    const discrepancy = typeDiscrepancyOf(workflow.issueTypes, requestedType, resolvedType);
    const resolvedGhState: "open" | "closed" = n.state?.toLowerCase() === "closed" ? "closed" : "open";
    const resolvedApmState = n.labels ? (workflow.stateLabels.find((s) => n.labels!.some((l) => l.name === s)) ?? null) : state;
    setSynced(meta.repo, n.number, { title: n.title, issueType: resolvedType, githubState: resolvedGhState, state: resolvedApmState });
    Object.assign(meta, { filed: n.number, url: n.html_url, title: n.title, state, issueType: resolvedType, typeDiscrepancy: discrepancy, appliedTurnId: turnId });
    await save(h, meta);
    setRow(meta, h.id);
    await deps.dropImages(meta.id).catch((e) => log(`images: ${(e as Error).message}`));
    meta.similar = await similar(meta.repo, n.title, n.number);
    if (meta.similar.length) {
      await save(h, meta);
      setRow(meta, h.id);
    }
    await card(h, { verb: "filed", repo: meta.repo, number: n.number, url: n.html_url, title: n.title, type: resolvedType, state, labels: createLabels(state, answer.labels), text: "" });
    await tell({
      title: `Filed #${n.number} in ${state}`, body: `${n.title} · ${meta.repo}`, key: `${meta.id}:${turnId}`,
      open: { type: "screen", screenId: "apm", params: { repo: meta.repo, issue: String(n.number) } }, data: { requestId: meta.id, repo: meta.repo, issue: String(n.number) },
    });
  }

  /* ---------- Changes from the agent's chat (6.6) ---------- */

  async function apply(h: PaseoAgentHandle, meta: RequestMeta, turnId: string | null, outcome: Outcome) {
    if (!meta.filed || (turnId && turnId === meta.appliedTurnId)) return;
    // A turn that cannot be applied is still marked handled, so the reconcile does not try it (and say so) again.
    const skip = async (text: string) => {
      if (turnId) {
        meta.appliedTurnId = turnId;
        await save(h, meta);
      }
      await note(h, meta, text);
    };
    if (outcome.kind !== "completed" || !turnId) return skip(NOT_APPLIED);
    const [issue, workflow, formats] = await Promise.all([getIssue(meta.repo, meta.filed), deps.workflow(meta.repo), deps.formats(meta.repo)]);
    const current = labelNames(issue);
    const state = current.find((l) => workflow.stateLabels.includes(l)) ?? null;
    const ghState: "open" | "closed" = issue.state.toLowerCase() === "closed" ? "closed" : "open";
    setSynced(meta.repo, meta.filed, { title: issue.title, issueType: issue.type?.name ?? null, githubState: ghState, state });
    if (issue.state === "closed" || state !== meta.state) {
      await note(h, meta, `#${meta.filed} is ${issue.state === "closed" ? "closed" : state ? `in ${state}` : "out of its start state"} now; change it on GitHub.`);
      try { await h.archive(); } catch (e) { log(`archive: ${(e as Error).message}`); }
      setRow(meta, h.id, { archived: true });
      return;
    }
    const turn = await readTurn(h, turnId);
    // A newer turn already started: skip without moving appliedTurnId; the next turn or the reconcile applies it.
    if (!turn.entries.length) return;
    if (usedTool(turn.entries)) return skip(`Not applied: ${USED_TOOL.split(";")[0].toLowerCase()}. Please say it again.`);
    const types = formats.formats.map((f) => f.name);
    const allowed = workflow.labels.filter((l) => SUGGESTED_GROUPS.includes(l.group)).map((l) => l.name);
    const answer = parseAnswer(textOf(turn.entries), types, allowed);
    if (!answer) return skip(NOT_APPLIED);
    const conflict = labelConflictProblem(answer.labels, workflow.labels);
    if (conflict) return skip(`Not applied: ${conflict.charAt(0).toLowerCase()}${conflict.slice(1)} Please say it again.`);
    if (answer.action === "close") {
      await closeIssue(meta.repo, meta.filed);
      setSynced(meta.repo, meta.filed, { title: issue.title, issueType: issue.type?.name ?? meta.issueType ?? null, githubState: "closed", state: null });
      Object.assign(meta, { closed: true, appliedTurnId: turnId });
      await save(h, meta);
      setRow(meta, h.id);
      await card(h, { verb: "closed", repo: meta.repo, number: meta.filed, url: meta.url ?? null, title: meta.title ?? "", type: null, state: null, labels: [], text: "Closed as not planned" });
      return tell({ title: `Closed #${meta.filed}`, body: `${meta.title ?? ""} · ${meta.repo}`, key: `${meta.id}:${turnId}`, open: { type: "screen", screenId: "apm", params: { repo: meta.repo, issue: String(meta.filed) } }, data: { requestId: meta.id, repo: meta.repo, issue: String(meta.filed) } });
    }
    const title = stripMarkers(answer.title).trim();
    const body = buildBody(answer.body, meta.text, meta.id);
    const labels = patchLabels(current, workflow.stateLabels, allowed, answer.labels);
    const requestedType = issueTypeOf(workflow.issueTypes, answer.type, formats.formats.find((f) => f.name === answer.type)?.type ?? issue.type?.name ?? null);
    const patched = await patch(meta.repo, meta.filed, { title, body, labels, ...(requestedType ? { type: requestedType } : {}) });
    const resolvedType = await observeType(meta.repo, meta.filed, patched, workflow.issueTypes);
    const discrepancy = typeDiscrepancyOf(workflow.issueTypes, requestedType, resolvedType);
    setSynced(meta.repo, meta.filed, { title, issueType: resolvedType, githubState: "open", state });
    const diff = changeLine({ title: issue.title, body: issue.body ?? "", labels: current, type: issue.type?.name ?? null }, { title, body, labels, type: resolvedType });
    Object.assign(meta, { title, issueType: resolvedType, typeDiscrepancy: discrepancy, appliedTurnId: turnId, draft: answer, draftTurnId: turnId });
    await save(h, meta);
    setRow(meta, h.id);
    await card(h, { verb: "updated", repo: meta.repo, number: meta.filed, url: meta.url ?? null, title, type: resolvedType, state, labels, text: diff });
    await tell({ title: `Updated #${meta.filed}`, body: `${title} · ${meta.repo}`, key: `${meta.id}:${turnId}`, open: { type: "screen", screenId: "apm", params: { repo: meta.repo, issue: String(meta.filed) } }, data: { requestId: meta.id, repo: meta.repo, issue: String(meta.filed) } });
  }

  return { file, apply };
}
export type IntakeFiling = ReturnType<typeof createIntakeFiling>;
