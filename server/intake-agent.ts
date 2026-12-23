// The drafting agent's lifecycle (docs/design.md section 6.4): start it, wait for its turn, check the answer, hold the
// draft in preview or fail the request. It never files; server/intake-filing.ts does.
import type { PaseoAgentHandle } from "@getpaseo/client";
import {
  changeLine, createLabels, draftPrompt, firstLineOf, issueTypeOf, labelConflictProblem, parseAnswer, stripMarkers, SUGGESTED_GROUPS, answerJsonSchema,
  type Answer,
} from "../shared/contracts.ts";
import { firstLine } from "../shared/helpers.mjs";
import { ignore } from "../shared/ignore.mjs";
import { lightChoice, models, providers, type LightSpec } from "./drafting-agent.ts";
import { META_KEY, metaOf, USED_TOOL, type Api, type Entry, type IntakeContext, type RequestMeta } from "./intake-context.ts";

const isPlanExit = (name: string) => /exit_?plan_?mode/i.test(name);

export function createIntakeAgent(ctx: IntakeContext) {
  const { deps, log, setRow, save, tell, card, note } = ctx;

  async function start(api: Api, meta: RequestMeta): Promise<PaseoAgentHandle> {
    const settings = await deps.settings();
    const pinned = meta.provider || settings.requests.provider || undefined;
    const { options, current, ranked } = await providers(api, pinned);
    if (!current) throw new Error("No agent on this host can draft without tools. Choose one in the New request sheet or under Settings, Default drafting agent.");
    // A provider the user chose is tried alone; otherwise every usable one in ranked order, so one out of quota does not stop the draft.
    const tries = pinned && current === pinned ? [current] : ranked;
    const [workflow, formats] = await Promise.all([deps.workflow(meta.repo), deps.formats(meta.repo)]);
    const allowed = workflow.labels.filter((l) => SUGGESTED_GROUPS.includes(l.group));
    const images = await deps.loadImages(meta.id);
    const prompt = draftPrompt({ repo: meta.repo, text: meta.text, formats: formats.formats, labels: workflow.labels, intake: workflow.intake, images: images.length });
    const cwd = await deps.scratch();
    let handle: PaseoAgentHandle | null = null;
    let lastError: unknown = null;
    const lights = (await deps.lightModels?.()) ?? new Map<string, LightSpec>();
    for (const target of tries) {
      const mode = options.find((o) => o.id === target)?.mode;
      const listed = await models(api, target);
      const light = lightChoice(listed, lights.get(target));
      // The SDK takes one "provider/model" string, so a model is always named: a model pinned in Settings, else the light one.
      const model = (settings.requests.provider === target && settings.requests.model) || light.model?.id;
      if (!mode || !model) { lastError = new Error(`${target} lists no models on this host`); continue; }
      const thinking = model === light.model?.id ? light.thinking : null;
      try {
        handle = await api.agents.create({
          idempotencyKey: `${meta.id}:${meta.attempt}`,
          config: { provider: `${target}/${model}`, modeId: mode, ...(thinking ? { thinkingOptionId: thinking } : {}) },
          cwd, prompt, background: true, ...(images.length ? { images } : {}),
          outputSchema: answerJsonSchema(formats.formats.map((f) => f.name), allowed.map((l) => l.name)),
          title: `Request: ${firstLineOf(meta.text, 60)}`,
          labels: { [META_KEY]: meta.repo },
          metadata: { [META_KEY]: JSON.parse(JSON.stringify(meta)) },
        });
        break;
      } catch (e) { lastError = e; }
    }
    if (!handle) throw lastError instanceof Error ? lastError : new Error("No agent on this host could start the draft");
    setRow(meta, handle.id);
    return handle;
  }

  // The finished turn: its entries, and its id. With turnId, only that turn's entries (empty when a newer turn started).
  async function readTurn(h: PaseoAgentHandle, turnId: string | null): Promise<{ turnId: string | null; entries: Entry[] }> {
    const page = await h.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const all = page.entries ?? [];
    const id = turnId ?? [...all].reverse().find((e) => e.turnId)?.turnId ?? null;
    return { turnId: id, entries: id ? all.filter((e) => e.turnId === id) : all };
  }
  const usedTool = (entries: Entry[]) => entries.some((e) => e.item.type === "tool_call" && !isPlanExit(String((e.item as { name?: unknown }).name ?? "")));
  const textOf = (entries: Entry[]) => entries.filter((e) => e.item.type === "assistant_message").map((e) => (e.item as { text: string }).text).join("\n\n");

  async function fail(h: PaseoAgentHandle | null, meta: RequestMeta, reason: string, turnId?: string | null) {
    if (h) {
      // Interrupt the turn if it still runs; the handle has no cancel.
      try { if (h.status !== "idle") await h.reload(); } catch (e) { log(`interrupt: ${(e as Error).message}`); }
    }
    // A failed revision keeps the previous draft in preview instead of discarding the session.
    if (meta.draft) {
      meta.drafting = false;
      meta.reviseError = reason;
      if (turnId) meta.draftTurnId = turnId;
      if (h) {
        try { await save(h, meta); } catch (e) { log(`metadata: ${(e as Error).message}`); }
        await note(h, meta, `Couldn't update draft: ${reason}. Previous draft kept.`);
      }
      setRow(meta, h?.id ?? null);
      await tell({
        title: "Couldn't update your draft", body: `${reason}. Previous draft kept.`, key: `${meta.id}:${turnId ?? meta.turnStartedAt ?? meta.attempt}:revise-failed`,
        open: { type: "screen", screenId: "apm", params: { preview: meta.id } }, data: { requestId: meta.id, preview: meta.id },
      });
      return;
    }
    meta.failed = reason;
    meta.drafting = false;
    if (h) {
      try { await save(h, meta); } catch (e) { log(`metadata: ${(e as Error).message}`); }
      try { await h.archive(); } catch (e) { log(`archive: ${(e as Error).message}`); }
    }
    setRow(meta, h?.id ?? null, { archived: true });
    await tell({
      title: "Couldn't draft your request", body: `${reason}. Your words are kept.`, key: `${meta.id}:${meta.attempt}:failed`,
      open: { type: "screen", screenId: "apm", params: { requests: "1" } }, data: { requestId: meta.id, requests: "1" },
    });
  }

  // Steps 4 and 5 of 6.4: wait, check the turn, file. budget: what is left of the five minutes.
  async function follow(h: PaseoAgentHandle, meta: RequestMeta, budget: number) {
    const deadline = deps.now() + budget;
    // A failed turn is recorded by id, so neither the turn hook nor a reconcile handles it a second time.
    const failTurn = async (reason: string) => fail(h, meta, reason, (await readTurn(h, null).catch((e) => { ignore("turn unreadable while failing the request; the failure carries no turn id", e); return null; }))?.turnId ?? null);
    let plan = "";
    let res = await h.waitForFinish(Math.max(1, budget));
    if (res.status === "permission") {
      const perms = res.final?.pendingPermissions ?? h.pendingPermissions ?? [];
      const exitOnly = perms.length > 0 && perms.every((p) => isPlanExit(p.name) || p.kind === "plan");
      for (const p of perms) {
        if (exitOnly && typeof p.input?.plan === "string") plan = p.input.plan;
        await h.respondToPermission({
          requestId: p.id,
          response: { behavior: "deny", message: exitOnly ? "Stay in plan mode: answer with the JSON in your message." : "No tools: answer from the prompt alone.", interrupt: !exitOnly },
        });
      }
      if (!exitOnly) return failTurn(USED_TOOL);
      res = await h.waitForFinish(Math.max(1, deadline - deps.now()));
      if (res.status === "permission") return failTurn(USED_TOOL);
    }
    if (res.status === "timeout") return failTurn("The agent didn't answer within 5 minutes");
    if (res.status === "error") return failTurn(`The agent stopped${res.error ? `: ${res.error}` : ""}`);
    const turn = await readTurn(h, null);
    await settle(h, meta, turn, res.lastMessage ?? "", plan);
  }

  async function settle(h: PaseoAgentHandle, meta: RequestMeta, turn: { turnId: string | null; entries: Entry[] }, lastMessage = "", plan = "") {
    if (usedTool(turn.entries)) return fail(h, meta, USED_TOOL, turn.turnId);
    const [workflow, formats] = await Promise.all([deps.workflow(meta.repo), deps.formats(meta.repo)]);
    const types = formats.formats.map((f) => f.name);
    const allowed = workflow.labels.filter((l) => SUGGESTED_GROUPS.includes(l.group)).map((l) => l.name);
    const answer = [textOf(turn.entries), lastMessage, plan].map((t) => (t ? parseAnswer(t, types, allowed) : null)).find(Boolean) ?? null;
    if (!answer) return fail(h, meta, "The agent's answer was not an issue", turn.turnId);
    if (answer.action === "close") {
      if (meta.draft) {
        meta.closed = true;
        meta.drafting = false;
        delete meta.reviseError;
        await save(h, meta);
        await h.archive().catch((e) => log(`archive: ${(e as Error).message}`));
        await deps.discard?.(meta.id).catch((e) => log(`discard: ${(e as Error).message}`));
        setRow(meta, h.id, { archived: true });
        await note(h, meta, "Draft discarded; nothing was filed.");
        return;
      }
      return fail(h, meta, "The agent answered to close it; nothing was filed");
    }
    const conflict = labelConflictProblem(answer.labels, workflow.labels);
    if (conflict) return fail(h, meta, conflict, turn.turnId);
    const effectiveType = issueTypeOf(workflow.issueTypes, answer.type, formats.formats.find((f) => f.name === answer.type)?.type ?? null);
    // Never auto-file on GitHub: hold the draft in preview until the user explicitly confirms.
    await ready(h, meta, answer, turn.turnId, workflow.intake.state, effectiveType);
  }

  async function ready(h: PaseoAgentHandle, meta: RequestMeta, answer: Answer, turnId: string | null, state: string, effectiveType: string | null) {
    const prev = meta.draft;
    const prevType = meta.draftType !== undefined ? meta.draftType : (prev?.type ?? null);
    const title = stripMarkers(answer.title).trim();
    const diff = prev
      ? changeLine(
        { title: stripMarkers(prev.title).trim(), body: stripMarkers(prev.body).trim(), labels: prev.labels, type: prevType },
        { title, body: stripMarkers(answer.body).trim(), labels: answer.labels, type: effectiveType },
      )
      : "Not filed yet — preview and confirm on the board.";
    meta.draft = answer;
    meta.draftType = effectiveType;
    meta.draftState = state;
    meta.draftTurnId = turnId;
    meta.title = title;
    meta.drafting = false;
    delete meta.reviseError;
    delete meta.fileError;
    await save(h, meta);
    setRow(meta, h.id);
    await card(h, { verb: "drafted", repo: meta.repo, number: null, url: null, title, type: effectiveType, state, labels: createLabels(state, answer.labels), text: diff });
    await tell({
      title: prev ? "Updated draft ready" : "Draft ready to review",
      body: `${title} · ${meta.repo}`,
      key: `${meta.id}:${turnId ?? meta.attempt}:draft`,
      open: { type: "screen", screenId: "apm", params: { preview: meta.id } },
      data: { requestId: meta.id, preview: meta.id },
    });
  }

  // A filing worker that throws (a metadata write, a timeline read) must not leave the row on "Filing": the request
  // fails with the reason, unless the issue was already filed, which the marker then keeps from being filed twice.
  const guarded = (h: PaseoAgentHandle, meta: RequestMeta, work: () => Promise<void>) => async () => {
    try {
      await work();
    } catch (e) {
      log(`${meta.id}: ${(e as Error).message}`);
      if (!meta.filed && !meta.closed && !meta.failed && !meta.fileError) await fail(h, meta, `The board stopped: ${firstLine(e)}`);
    }
  };

  async function fresh(api: Api, agentId: string): Promise<{ h: PaseoAgentHandle; meta: RequestMeta | null }> {
    const h = api.agents.ref(agentId);
    await h.refresh();
    return { h, meta: metaOf(h.metadata) };
  }

  return { start, readTurn, usedTool, textOf, fail, follow, settle, ready, guarded, fresh };
}
export type IntakeAgent = ReturnType<typeof createIntakeAgent>;
