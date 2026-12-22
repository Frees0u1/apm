// New request (docs/design.md section 6): the drafting agent, filing, follow-up changes from the agent's chat, the
// reconcile and the Requests list. Everything runs in the board's server, not on the phone. The pure parts live in
// shared/request.ts; this file only orders the calls. Dependencies are injected so test/intake.test.ts can drive it
// with a fake PaseoApi and a fake gh.
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import {
  buildBody, changeLine, createLabels, draftPrompt, draftRecheck, FILING_TIMEOUT_MS, firstLineOf, ISSUE_CARD_KIND, issueTypeOf, labelConflictProblem, parseAnswer,
  patchLabels, reconcileTypeDiscrepancy, REQUEST_TTL_MS, stripMarkers, SUGGESTED_GROUPS, answerJsonSchema, typeDiscrepancyOf,
  type Answer, type IssueCard, type RequestImage, type RequestRow, type Settings, type TypeDiscrepancy, type Workflow,
} from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import { lightChoice, models, providers, type LightSpec } from "./drafting-agent.ts";
import type { RepoFormats } from "./formats.ts";
import { createIntakeGitHub, type FiledIssue, type SyncedIssue } from "./intake-github.ts";

type Api = Pick<PaseoApi, "agents" | "providers">;
type Entry = Awaited<ReturnType<PaseoAgentHandle["timeline"]["refetch"]>>["entries"][number];
type Outcome = { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string };
type Notice = { title: string; body: string; key?: string; open?: { type: "screen"; screenId: string; params?: Record<string, string> }; data?: Record<string, string> };

export type IntakeDeps = {
  gh(args: string[], input?: string): Promise<string>;
  login(): Promise<string>;
  settings(): Promise<Settings>;
  workflow(repo: string): Promise<Workflow>;
  formats(repo: string): Promise<RepoFormats>;
  notify(n: Notice): Promise<unknown>;
  // The empty directory every request agent starts in (~/.cache/apm/requests), made if missing. It is one directory
  // for all requests, so Paseo registers one project for them, not one per request.
  scratch(): Promise<string>;
  // Removes the request's images once the request has left the list.
  discard?(id: string): Promise<void>;
  // A request's images, kept outside the scratch directory so Retry passes them to the next agent; [] when it has none.
  saveImages(id: string, images: RequestImage[]): Promise<void>;
  loadImages(id: string): Promise<RequestImage[]>;
  // Removes them once the issue is filed: later changes go to the same agent, which already holds them.
  dropImages(id: string): Promise<void>;
  lightModels?(): Promise<Map<string, LightSpec>>;
  // The owner/name of a checkout's origin remote, for /request typed in an agent's composer; null when none.
  remoteOf(cwd: string): Promise<string | null>;
  now(): number;
  log?(message: string): void;
};

// What the board keeps on the agent ("apm.request" in its metadata); the only state that survives a restart.
export type RequestMeta = {
  id: string; repo: string; text: string; startedAt: string; attempt: number;
  // The drafting provider the user picked in the sheet for this request; empty = the suggestion.
  provider?: string;
  turnStartedAt?: string; drafting?: boolean; filing?: boolean;
  failed?: string; fileError?: string; reviseError?: string;
  draft?: Answer; draftType?: string | null; draftState?: string; draftTurnId?: string | null;
  filed?: number; url?: string; title?: string; state?: string; issueType?: string | null; typeDiscrepancy?: TypeDiscrepancy | null; appliedTurnId?: string | null; similar?: number[]; closed?: boolean;
  // Set by Clear on the newest attempt of a failed request: the list never shows it again.
  cleared?: boolean;
};
export const META_KEY = "apm.request";
export const metaOf = (metadata: unknown): RequestMeta | null => {
  const m = (metadata as Record<string, unknown> | null | undefined)?.[META_KEY] as RequestMeta | undefined;
  return m && typeof m === "object" && typeof m.id === "string" && typeof m.repo === "string" ? m : null;
};

const isPlanExit = (name: string) => /exit_?plan_?mode/i.test(name);

export const USED_TOOL = "The agent used a tool; nothing was filed";
export const NOT_APPLIED = "Not applied, please say it again.";

export function createIntake(deps: IntakeDeps) {
  // One worker per request: the filing path, the hook and the reconcile chain on this map; the reconcile skips held ids.
  const inflight = new Map<string, Promise<void>>();
  // The Requests list, a view rebuilt from the agents' metadata by every reconcile.
  const rows = new Map<string, RequestRow>();
  // Live GitHub status for submitted issues, kept separate from meta.state (which records the start-state guard).
  const synced = new Map<string, SyncedIssue>();
  const { findFiled, similar, getIssue, patch, closeIssue, observeType, fetchSubmitted } = createIntakeGitHub(deps);
  const syncVer = new Map<string, number>();
  // Monotonic and never reset, so a pruned-then-recreated key cannot match an old snapshot version.
  let syncClock = 0;
  const issueKey = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;
  const setSynced = (repo: string, number: number, next: SyncedIssue) => {
    const key = issueKey(repo, number);
    syncVer.set(key, ++syncClock);
    synced.set(key, next);
  };
  // Cleared requests and the attempt that was cleared, for a pass that read the agents before the clear was saved.
  const cleared = new Map<string, number>();
  const subscribers = new Set<(rows: RequestRow[]) => void>();
  let lastApi: Api | null = null;
  let reconciling: Promise<void> | null = null;
  const log = (m: string) => deps.log?.(`[apm requests] ${m}`);
  const iso = () => new Date(deps.now()).toISOString();

  function hold(id: string, work: () => Promise<void>): Promise<void> {
    const prev = inflight.get(id) ?? Promise.resolve();
    const next: Promise<void> = prev.then(work).catch((e) => log(`${id}: ${(e as Error).message}`)).finally(() => {
      if (inflight.get(id) === next) inflight.delete(id);
    });
    inflight.set(id, next);
    return next;
  }

  const list = () => [...rows.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const publish = () => { const r = list(); for (const s of subscribers) s(r); };
  function setRow(meta: RequestMeta, agentId: string | null, extra: Partial<RequestRow> = {}) {
    const prev = rows.get(meta.id);
    const status: RequestRow["status"] =
      meta.closed ? "closed"
      : meta.filed ? "filed"
      : meta.failed || meta.fileError ? "failed"
      : meta.filing ? "filing"
      : meta.draft && !meta.drafting ? "preview"
      : "drafting";
    const live = meta.filed ? synced.get(issueKey(meta.repo, meta.filed)) : undefined;
    const issueType = live !== undefined ? live.issueType : (meta.issueType ?? null);
    const githubState = live !== undefined ? live.githubState : (meta.closed ? "closed" : meta.filed ? "open" : null);
    rows.set(meta.id, {
      id: meta.id, repo: meta.repo, text: meta.text, startedAt: meta.startedAt, agentId,
      status,
      archived: extra.archived ?? prev?.archived ?? false,
      number: meta.filed ?? null, url: meta.url ?? null,
      title: live?.title ?? meta.title ?? null,
      state: live !== undefined ? live.state : (meta.closed ? null : meta.state ?? meta.draftState ?? null),
      draft: meta.draft ? {
        type: meta.draftType !== undefined ? meta.draftType : meta.draft.type,
        title: stripMarkers(meta.draft.title).trim(),
        body: stripMarkers(meta.draft.body).trim(),
        labels: meta.draft.labels,
        state: meta.draftState ?? meta.state ?? "Triage",
      } : null,
      issueType,
      typeDiscrepancy: reconcileTypeDiscrepancy(meta.typeDiscrepancy, issueType, githubState),
      githubState,
      similar: meta.similar ?? [],
      error: meta.failed ?? meta.fileError ?? meta.reviseError ?? null,
      retry: meta.failed ? "agent" : meta.fileError ? "github" : null,
      updatedAt: extra.updatedAt ?? iso(),
    });
    publish();
  }

  async function save(h: PaseoAgentHandle, meta: RequestMeta) {
    await h.setMetadata({ [META_KEY]: JSON.parse(JSON.stringify(meta)) });
  }

  // Tell: the open board hears it through the subscription; otherwise a notification. A dropped one is fine.
  async function tell(n: Notice) {
    if (subscribers.size) return;
    try {
      await deps.notify(n);
    } catch (e) {
      log(`notification: ${(e as Error).message}`);
    }
  }

  async function card(h: PaseoAgentHandle, data: IssueCard) {
    try {
      await h.timeline.append({ type: "plugin", id: `${ISSUE_CARD_KIND}:${deps.now()}:${Math.random().toString(36).slice(2, 8)}`, kind: ISSUE_CARD_KIND, version: 1, data });
    } catch (e) {
      log(`timeline: ${(e as Error).message}`);
    }
  }
  const note = (h: PaseoAgentHandle, meta: RequestMeta, text: string) =>
    card(h, { verb: "note", repo: meta.repo, number: meta.filed ?? null, url: meta.url ?? null, title: "", type: null, state: null, labels: [], text });

  /* ---------- Filing ---------- */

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
    const failTurn = async (reason: string) => fail(h, meta, reason, (await readTurn(h, null).catch(() => null))?.turnId ?? null);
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

  async function file(h: PaseoAgentHandle, meta: RequestMeta, answer: Answer, turnId: string | null) {
    const failFile = async (e: unknown) => {
      meta.filing = false;
      meta.fileError = `GitHub: ${(e as Error).message.split("\n")[0]}`;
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
    const current = issue.labels.map((l) => l.name);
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

  // A filing worker that throws (a metadata write, a timeline read) must not leave the row on "Filing": the request
  // fails with the reason, unless the issue was already filed, which the marker then keeps from being filed twice.
  const guarded = (h: PaseoAgentHandle, meta: RequestMeta, work: () => Promise<void>) => async () => {
    try {
      await work();
    } catch (e) {
      log(`${meta.id}: ${(e as Error).message}`);
      if (!meta.filed && !meta.closed && !meta.failed && !meta.fileError) await fail(h, meta, `The board stopped: ${(e as Error).message.split("\n")[0]}`);
    }
  };

  async function fresh(api: Api, agentId: string): Promise<{ h: PaseoAgentHandle; meta: RequestMeta | null }> {
    const h = api.agents.ref(agentId);
    await h.refresh();
    return { h, meta: metaOf(h.metadata) };
  }

  /* ---------- Reconcile (6.4 step 8) ---------- */

  async function agentsOf(api: Api, repo: string): Promise<PaseoAgent[]> {
    const out: PaseoAgent[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await api.agents.list({ includeBackground: true, filter: { labels: { [META_KEY]: repo }, includeBackground: true, includeArchived: true }, page: { limit: 100, ...(cursor ? { cursor } : {}) } });
      out.push(...res.entries.map((e) => e.agent));
      if (!res.pageInfo.hasMore || !res.pageInfo.nextCursor) break;
      cursor = res.pageInfo.nextCursor;
    }
    return out;
  }

  // The newest attempt of each request speaks for it.
  function newestAttempts(agents: PaseoAgent[], repo: string) {
    const latest = new Map<string, { agent: PaseoAgent; meta: RequestMeta }>();
    for (const agent of agents) {
      const meta = metaOf(agent.metadata);
      if (!meta || meta.repo.toLowerCase() !== repo.toLowerCase()) continue;
      const prev = latest.get(meta.id);
      if (!prev || meta.attempt > prev.meta.attempt) latest.set(meta.id, { agent, meta });
    }
    return latest;
  }

  async function reconcileOnce(api: Api) {
    const { repos } = await deps.settings();
    const now = deps.now();
    const seen = new Set<string>();
    for (const repo of repos) {
      let agents: PaseoAgent[];
      try {
        agents = await agentsOf(api, repo);
      } catch (e) {
        log(`list ${repo}: ${(e as Error).message}`);
        // Keep what the list showed for this repository until a listing works again.
        for (const r of rows.values()) if (r.repo.toLowerCase() === repo.toLowerCase()) seen.add(r.id);
        continue;
      }
      const latest = newestAttempts(agents, repo);
      for (const { agent, meta } of latest.values()) {
        const last = Date.parse(agent.updatedAt) || Date.parse(meta.startedAt);
        // A draft nobody confirmed ages out with the rest of the list after a day: the agent is archived and nothing is filed.
        const unconfirmed = !!meta.draft && !meta.drafting && !meta.filing && !meta.filed;
        const active = !meta.failed && !meta.fileError && !meta.filed && !meta.closed && !agent.archivedAt && !(unconfirmed && now - last > REQUEST_TTL_MS);
        if (!active && now - last > REQUEST_TTL_MS) {
          // Filed rows go after a day, and the agent with them.
          if (!agent.archivedAt) await api.agents.ref(agent).archive().catch((e) => ignore("archiving an expired row's agent; the next reconcile tries again", e));
          await deps.discard?.(meta.id).catch((e) => ignore("discarding an expired row's images; the next reconcile tries again", e));
          continue;
        }
        // A cleared request stays out, also when this pass listed its agents before the clear saved.
        if (meta.cleared || (cleared.get(meta.id) ?? 0) >= meta.attempt) continue;
        seen.add(meta.id);
        if (!inflight.has(meta.id)) setRow(meta, agent.id, { archived: !!agent.archivedAt, updatedAt: agent.updatedAt });
        if (inflight.has(meta.id) || meta.failed || meta.closed || agent.archivedAt) continue;
        const h = api.agents.ref(agent);
        if (!meta.filed) {
          // A request with a failed create waits for Retry, which files the stored draft.
          if (meta.fileError) continue;
          if (meta.filing) {
            // The server stopped mid-confirm: check whether GitHub created it, otherwise return to preview.
            void hold(meta.id, guarded(h, meta, async () => {
              const existing = await findFiled(meta).catch(() => null);
              if (existing && meta.draft) return file(h, meta, meta.draft, meta.draftTurnId ?? null);
              meta.filing = false;
              await save(h, meta);
              setRow(meta, h.id);
            }));
            continue;
          }
          if (meta.draft && !meta.drafting) {
            // Waiting in preview; if a follow-up turn finished while the server was down, update the draft (never auto-file).
            if (agent.status === "idle") {
              const turn = await readTurn(h, null).catch(() => null);
              if (turn?.turnId && turn.turnId !== meta.draftTurnId) void hold(meta.id, guarded(h, meta, () => settle(h, meta, turn)));
            }
            continue;
          }
          const elapsed = now - Date.parse(meta.turnStartedAt ?? meta.startedAt);
          if (agent.status === "idle") void hold(meta.id, guarded(h, meta, async () => settle(h, meta, await readTurn(h, null))));
          else if (agent.status === "error" || agent.status === "closed") void hold(meta.id, () => fail(h, meta, `The agent stopped${agent.lastError ? `: ${agent.lastError}` : ""}`));
          else if (elapsed > FILING_TIMEOUT_MS) void hold(meta.id, () => fail(h, meta, "The agent didn't answer within 5 minutes"));
          else void hold(meta.id, guarded(h, meta, () => follow(h, meta, FILING_TIMEOUT_MS - elapsed)));
        } else if (!meta.closed && agent.status === "idle") {
          // A change turn that ended while the server was down. shortcut: its outcome is not kept after a restart, so
          // it is taken as completed; a cancelled turn rarely holds a whole answer, and parseAnswer refuses partial JSON.
          const turn = await readTurn(h, null).catch(() => null);
          if (turn?.turnId && turn.turnId !== meta.appliedTurnId) void hold(meta.id, () => apply(h, meta, turn.turnId, { kind: "completed" }));
        }
      }
    }
    for (const id of [...rows.keys()]) if (!seen.has(id) && !inflight.has(id)) rows.delete(id);
    const liveKeys = new Set([...rows.values()].filter((r) => r.number != null).map((r) => issueKey(r.repo, r.number!)));
    for (const key of [...synced.keys()]) {
      if (!liveKeys.has(key)) {
        synced.delete(key);
      }
    }
    publish();
    await syncSubmitted();
  }

  // Batch-sync submitted issues' native type, GitHub open/closed state, and APM state label via GraphQL.
  async function syncSubmitted() {
    const byRepo = new Map<string, number[]>();
    const snapVer = new Map<string, number>();
    for (const row of rows.values()) {
      if ((row.status !== "filed" && row.status !== "closed") || !row.number || !Number.isSafeInteger(row.number) || row.number <= 0) continue;
      if (inflight.has(row.id)) continue;
      const list = byRepo.get(row.repo) ?? [];
      if (!list.includes(row.number)) list.push(row.number);
      byRepo.set(row.repo, list);
      const key = issueKey(row.repo, row.number);
      snapVer.set(key, syncVer.get(key) ?? 0);
    }
    if (!byRepo.size) return;
    await Promise.allSettled([...byRepo.entries()].map(async ([repo, numbers]) => {
      const fetched = await fetchSubmitted(repo, numbers);
      for (const [number, next] of fetched) {
        const key = issueKey(repo, number);
        // Do not overwrite a newer local write (e.g. undo/reopen/apply/setType) that finished while this query ran.
        if ((syncVer.get(key) ?? 0) !== (snapVer.get(key) ?? 0)) continue;
        synced.set(key, next);
      }
    }));
    let changed = false;
    for (const [id, row] of rows) {
      if ((row.status !== "filed" && row.status !== "closed") || !row.number || inflight.has(id)) continue;
      const live = synced.get(issueKey(row.repo, row.number));
      if (!live) continue;
      const nextTitle = live.title ?? row.title;
      const nextDiscrepancy = reconcileTypeDiscrepancy(row.typeDiscrepancy, live.issueType, live.githubState);
      const discChanged = (row.typeDiscrepancy?.requested ?? null) !== (nextDiscrepancy?.requested ?? null)
        || (row.typeDiscrepancy?.observed ?? null) !== (nextDiscrepancy?.observed ?? null);
      if (row.title !== nextTitle || row.issueType !== live.issueType || row.githubState !== live.githubState || row.state !== live.state || discChanged) {
        rows.set(id, { ...row, title: nextTitle, issueType: live.issueType, typeDiscrepancy: nextDiscrepancy, githubState: live.githubState, state: live.state });
        changed = true;
      }
    }
    if (changed) publish();
  }

  function reconcile(api: Api): Promise<void> {
    lastApi = api;
    reconciling ??= reconcileOnce(api).catch((e) => log(`reconcile: ${(e as Error).message}`)).finally(() => { reconciling = null; });
    return reconciling;
  }

  // The first contact after start (an RPC, a subscriber, a hook) brings a PaseoApi; reconcile then.
  const touch = (api: Api) => { if (!lastApi) void reconcile(api); lastApi = api; };

  const rowOf = (id: string) => {
    const row = rows.get(id);
    if (!row) throw new Error("This request is no longer listed. Open the Requests list to refresh it.");
    return row;
  };

  async function repoOf(input: { repo?: string; cwd?: string }): Promise<string> {
    const { repos } = await deps.settings();
    const want = input.repo ?? (input.cwd ? await deps.remoteOf(input.cwd) : null);
    const repo = want ? repos.find((r) => r.toLowerCase() === want.toLowerCase()) : undefined;
    if (!repo) throw new Error(input.repo || !input.cwd ? `${want ?? "That repository"} is not on the board` : "This workspace is not a checkout of a repository on the APM board");
    return repo;
  }

  return {
    rows: list,
    inflight,
    reconcile,

    // Returns once the agent is started; waiting and filing go on in the background.
    async submit(api: Api, input: { repo?: string; cwd?: string; text: string; requestId: string; images?: RequestImage[]; provider?: string }): Promise<{ repo: string }> {
      touch(api);
      const repo = await repoOf(input);
      const known = rows.get(input.requestId);
      if (known) return { repo: known.repo };
      const meta: RequestMeta = { id: input.requestId, repo, text: input.text.trim(), startedAt: iso(), attempt: 1, ...(input.provider ? { provider: input.provider } : {}) };
      let started!: () => void;
      let refused!: (e: unknown) => void;
      const ready = new Promise<void>((res, rej) => { started = res; refused = rej; });
      void hold(meta.id, async () => {
        // A second Send with the same id that arrived before the first agent started.
        if (rows.has(meta.id)) return started();
        let h: PaseoAgentHandle;
        try {
          if (input.images?.length) await deps.saveImages(meta.id, input.images);
          h = await start(api, meta);
        } catch (e) {
          // No agent holds this request, so nothing would ever remove its images; a resend brings them again.
          await deps.discard?.(meta.id).catch((err) => ignore("discarding the images of a refused request; the start error is the one reported", err));
          return refused(e);
        }
        started();
        await guarded(h, meta, () => follow(h, meta, FILING_TIMEOUT_MS))();
      });
      await ready;
      return { repo };
    },

    // Confirms the previewed draft and files it on GitHub.
    async confirm(api: Api, id: string): Promise<{ number: number; url: string }> {
      touch(api);
      const row = rowOf(id);
      if (!row.agentId) throw new Error("No draft ready to confirm");
      let refused: string | null = null;
      let result: { number: number; url: string } | null = null;
      await hold(id, async () => {
        const { h, meta } = await fresh(api, row.agentId!);
        if (!meta?.draft) { refused = "No draft ready to confirm"; return; }
        if (meta.filed) { result = { number: meta.filed, url: meta.url ?? "" }; return; }
        if (meta.closed) { refused = "This draft was discarded"; return; }
        if (meta.drafting) { refused = "Wait for the updated draft before confirming"; return; }
        meta.filing = true;
        delete meta.fileError;
        delete meta.reviseError;
        await save(h, meta);
        setRow(meta, h.id);
        await file(h, meta, meta.draft, meta.draftTurnId ?? null);
        if (meta.fileError || (!meta.filed && meta.reviseError)) { refused = meta.fileError ?? meta.reviseError!; return; }
        if (meta.filed) result = { number: meta.filed, url: meta.url ?? "" };
      });
      if (refused) throw new Error(refused);
      if (!result) throw new Error("Couldn't file the issue. Try again.");
      return result;
    },

    // Sends user feedback to the drafting agent to regenerate the draft for preview again.
    async revise(api: Api, id: string, feedback: string): Promise<void> {
      touch(api);
      const row = rowOf(id);
      if (!row.agentId) throw new Error("No draft to revise");
      let refused: string | null = null;
      let followUp: { h: PaseoAgentHandle; meta: RequestMeta } | null = null;
      await hold(id, async () => {
        const { h, meta } = await fresh(api, row.agentId!);
        if (!meta?.draft) { refused = "No draft to revise"; return; }
        if (meta.filed) { refused = "This request is already filed; change it in the agent's chat"; return; }
        if (meta.closed) { refused = "This draft was discarded"; return; }
        if (meta.drafting) { refused = "Already regenerating this draft"; return; }
        if (h.archivedAt) { refused = "This drafting session has ended"; return; }
        meta.drafting = true;
        meta.turnStartedAt = iso();
        delete meta.reviseError;
        delete meta.fileError;
        await save(h, meta);
        setRow(meta, h.id);
        try {
          await h.send(feedback.trim());
        } catch (e) {
          meta.drafting = false;
          meta.reviseError = `Couldn't send feedback: ${(e as Error).message.split("\n")[0]}`;
          await save(h, meta).catch((err) => ignore("the row still shows the feedback error from memory; the next save retries", err));
          setRow(meta, h.id);
          refused = meta.reviseError;
          return;
        }
        followUp = { h, meta };
      });
      if (refused) throw new Error(refused);
      if (followUp) {
        const agentId = row.agentId;
        // Read the request again when its turn comes: a discard that ran in between must stand.
        void hold(id, async () => {
          const got = await fresh(api, agentId);
          if (!got.meta || got.meta.closed || got.h.archivedAt) return;
          await guarded(got.h, got.meta, () => follow(got.h, got.meta!, FILING_TIMEOUT_MS))();
        });
      }
    },

    // Discards an unfiled draft without posting anything to GitHub.
    async discard(api: Api, id: string): Promise<void> {
      touch(api);
      const row = rowOf(id);
      if (row.number) throw new Error("This request is already filed; use Close instead");
      await hold(id, async () => {
        if (row.agentId) {
          const { h, meta } = await fresh(api, row.agentId);
          if (meta) {
            if (meta.filed) throw new Error("This request is already filed; use Close instead");
            meta.closed = true;
            meta.drafting = false;
            meta.filing = false;
            delete meta.reviseError;
            delete meta.fileError;
            await save(h, meta);
            await h.archive().catch((e) => log(`archive: ${(e as Error).message}`));
            setRow(meta, h.id, { archived: true });
          }
        }
        await deps.discard?.(id).catch((e) => log(`discard: ${(e as Error).message}`));
      });
    },

    async retry(api: Api, id: string) {
      touch(api);
      const row = rowOf(id);
      if (row.status !== "failed") return;
      await hold(id, async () => {
        let got = row.agentId ? await fresh(api, row.agentId) : null;
        // A row without an agent is a Retry that could not start one: its reason sits on the newest saved attempt, which sets the next number.
        const newest = got ? undefined : newestAttempts(await agentsOf(api, row.repo), row.repo).get(id);
        if (newest) got = await fresh(api, newest.agent.id);
        const meta = got?.meta ?? null;
        if (meta?.cleared) return;
        if (row.retry === "github" && got && meta?.draft) return guarded(got.h, meta, () => file(got.h, meta, meta.draft!, meta.draftTurnId ?? null))();
        if (got && !got.h.archivedAt) await got.h.archive().catch((e) => ignore("archiving the old attempt's agent; the retry goes on with a new one", e));
        const next: RequestMeta = { id, repo: row.repo, text: row.text, startedAt: iso(), attempt: (meta?.attempt ?? 1) + 1, ...(meta?.provider ? { provider: meta.provider } : {}) };
        let h: PaseoAgentHandle;
        try {
          h = await start(api, next);
        } catch (e) {
          // No new agent stores this attempt: keep its reason on the previous one, so the reconcile shows it.
          if (got && meta) {
            meta.failed = (e as Error).message;
            await save(got.h, meta).catch((err) => ignore("keeping the failure reason on the old attempt; the start error is the one reported", err));
          }
          return fail(null, next, (e as Error).message);
        }
        void hold(id, guarded(h, next, () => follow(h, next, FILING_TIMEOUT_MS)));
      });
    },

    // Clear: a failed request leaves the list for good. It saves on the newest attempt, so a Retry that could not start an
    // agent clears too. It files nothing and changes no issue. A request that is no longer failed is refused.
    async clear(api: Api, id: string): Promise<void> {
      touch(api);
      const row = rowOf(id);
      if (row.status !== "failed") throw new Error("Only a failed request can be cleared");
      let refused: string | null = null;
      await hold(id, async () => {
        let newest: { agent: PaseoAgent; meta: RequestMeta } | undefined;
        try {
          newest = newestAttempts(await agentsOf(api, row.repo), row.repo).get(id);
        } catch (e) {
          refused = `Couldn't clear this request: ${(e as Error).message.split("\n")[0]}`;
          return;
        }
        if (newest) {
          const { meta } = newest;
          if (!meta.failed && !meta.fileError) { refused = "This request is no longer failed"; return; }
          // A create that failed on the wire may have made the issue: Clear must not hide it. Retry records it.
          if (!meta.failed) {
            const filed = await findFiled(meta).catch((e: Error) => e);
            if (filed) { refused = filed instanceof Error ? `Couldn't check GitHub before clearing: ${filed.message.split("\n")[0]}` : `This request was filed as #${filed.number}. Retry records it.`; return; }
          }
          const h = api.agents.ref(newest.agent);
          meta.cleared = true;
          try {
            await save(h, meta);
          } catch (e) {
            refused = `Couldn't clear this request: ${(e as Error).message.split("\n")[0]}`;
            return;
          }
          cleared.set(id, meta.attempt);
          if (!newest.agent.archivedAt) await h.archive().catch((e) => log(`archive: ${(e as Error).message}`));
        }
        await deps.discard?.(id).catch((e) => log(`discard: ${(e as Error).message}`));
        rows.delete(id);
        publish();
      });
      if (refused) throw new Error(refused);
    },

    // Undo in the toast, Close in the Requests list.
    async undo(api: Api, id: string): Promise<{ number: number }> {
      touch(api);
      const row = rowOf(id);
      if (!row.number || !row.agentId) throw new Error("Nothing was filed for this request");
      let number = row.number;
      let refused: string | null = null;
      await hold(id, async () => {
        const { h, meta } = await fresh(api, row.agentId!);
        if (!meta?.filed) throw new Error("Nothing was filed for this request");
        number = meta.filed;
        // Only while the issue is still where the board filed it: an issue an agent picked up is changed on GitHub.
        const [issue, workflow] = await Promise.all([getIssue(meta.repo, meta.filed), deps.workflow(meta.repo)]);
        const state = issue.labels.map((l) => l.name).find((l) => workflow.stateLabels.includes(l)) ?? null;
        const ghState: "open" | "closed" = issue.state.toLowerCase() === "closed" ? "closed" : "open";
        setSynced(meta.repo, meta.filed, { title: issue.title, issueType: issue.type?.name ?? null, githubState: ghState, state });
        if (issue.state === "closed" || state !== meta.state) {
          setRow(meta, h.id);
          refused = `#${meta.filed} is ${issue.state === "closed" ? "closed" : state ? `in ${state}` : "out of its start state"} now; change it on GitHub.`;
          return;
        }
        await closeIssue(meta.repo, meta.filed);
        setSynced(meta.repo, meta.filed, { title: issue.title, issueType: issue.type?.name ?? meta.issueType ?? null, githubState: "closed", state: null });
        meta.closed = true;
        await save(h, meta);
        await h.archive().catch((e) => log(`archive: ${(e as Error).message}`));
        setRow(meta, h.id, { archived: true });
      });
      if (refused) throw new Error(refused);
      const after = rows.get(id);
      if (after?.status !== "closed") throw new Error(`Couldn't close #${number}. Try again, or close it on GitHub.`);
      return { number };
    },

    // Reopen after Undo: intake.state goes back; the agent stays archived.
    async reopen(api: Api, id: string): Promise<{ number: number }> {
      touch(api);
      const row = rowOf(id);
      if (!row.number || !row.agentId) throw new Error("Nothing was filed for this request");
      const number = row.number;
      // Only a request the board closed; a late tap must not push an issue that moved on back to its start state.
      if (row.status !== "closed") return { number };
      await hold(id, async () => {
        const [issue, workflow] = await Promise.all([getIssue(row.repo, number), deps.workflow(row.repo)]);
        if (issue.state !== "closed") return;
        const labels = [...issue.labels.map((l) => l.name).filter((l) => !workflow.stateLabels.includes(l)), workflow.intake.state];
        await patch(row.repo, number, { state: "open", labels });
        const { h, meta } = await fresh(api, row.agentId!);
        setSynced(row.repo, number, { title: issue.title, issueType: issue.type?.name ?? null, githubState: "open", state: workflow.intake.state });
        if (meta) {
          Object.assign(meta, { closed: false, state: workflow.intake.state });
          await save(h, meta).catch((err) => ignore("the row follows the GitHub state from memory; the next reconcile saves it", err));
          setRow(meta, h.id, { archived: true });
        }
      });
      if (rows.get(id)?.status === "closed") throw new Error(`Couldn't reopen #${number}. Try again, or reopen it on GitHub.`);
      return { number };
    },

    // Sets a missing or mismatched native issue type on an already-filed issue (PATCH only, never POST).
    async setType(api: Api, id: string): Promise<{ number: number; issueType: string | null; typeDiscrepancy: TypeDiscrepancy | null }> {
      touch(api);
      const row = rowOf(id);
      if (!row.number || !row.agentId) throw new Error("Nothing was filed for this request");
      let refused: string | null = null;
      let result: { number: number; issueType: string | null; typeDiscrepancy: TypeDiscrepancy | null } | null = null;
      await hold(id, async () => {
        const { h, meta } = await fresh(api, row.agentId!);
        if (!meta?.filed) { refused = "Nothing was filed for this request"; return; }
        if (meta.closed) { refused = `#${meta.filed} is closed; change it on GitHub.`; return; }
        const requested = meta.typeDiscrepancy?.requested ?? null;
        if (!requested) {
          result = { number: meta.filed, issueType: meta.issueType ?? null, typeDiscrepancy: null };
          return;
        }
        const [issue, workflow] = await Promise.all([getIssue(meta.repo, meta.filed), deps.workflow(meta.repo)]);
        const currentLabels = issue.labels.map((l) => l.name);
        const state = currentLabels.find((l) => workflow.stateLabels.includes(l)) ?? null;
        const ghState: "open" | "closed" = issue.state.toLowerCase() === "closed" ? "closed" : "open";
        if (ghState === "closed") {
          setSynced(meta.repo, meta.filed, { title: issue.title, issueType: issue.type?.name ?? null, githubState: "closed", state });
          meta.issueType = issue.type?.name ?? null;
          meta.typeDiscrepancy = null;
          await save(h, meta);
          setRow(meta, h.id);
          refused = `#${meta.filed} is closed; change it on GitHub.`;
          return;
        }
        const patched = await patch(meta.repo, meta.filed, { type: requested });
        const resolvedType = await observeType(meta.repo, meta.filed, patched, workflow.issueTypes);
        const discrepancy = typeDiscrepancyOf(workflow.issueTypes, requested, resolvedType);
        setSynced(meta.repo, meta.filed, { title: issue.title, issueType: resolvedType, githubState: "open", state });
        meta.issueType = resolvedType;
        meta.typeDiscrepancy = discrepancy;
        await save(h, meta);
        setRow(meta, h.id);
        result = { number: meta.filed, issueType: resolvedType, typeDiscrepancy: discrepancy };
      });
      if (refused) throw new Error(refused);
      if (!result) throw new Error("Couldn't set the issue type. Try again.");
      return result;
    },

    // agent.turn.after: filed requests apply edits to GitHub; unfiled drafts update the preview (never auto-file).
    async onTurn(api: Api, payload: { agent: { id: string; metadata: Record<string, unknown> }; turnId: string | null; outcome: Outcome }) {
      touch(api);
      const seen = metaOf(payload.agent.metadata);
      if (!seen) return;
      await hold(seen.id, async () => {
        const { h, meta } = await fresh(api, payload.agent.id);
        if (!meta || h.archivedAt || meta.closed || meta.failed || meta.cleared) return;
        if (meta.filed) return apply(h, meta, payload.turnId, payload.outcome);
        if (payload.turnId && payload.turnId === meta.draftTurnId) return;
        if (payload.outcome.kind !== "completed" || !payload.turnId) return fail(h, meta, NOT_APPLIED, payload.turnId);
        const turn = await readTurn(h, payload.turnId);
        if (!turn.entries.length) return;
        await settle(h, meta, turn);
      });
    },

    providers: async (api: Api, provider?: string) => {
      touch(api);
      const settings = await deps.settings();
      const { options, current, ranked } = await providers(api, provider ?? (settings.requests.provider || undefined));
      const shown = provider ?? current;
      const listed = shown ? await models(api, shown) : [];
      const lights = (await deps.lightModels?.()) ?? new Map<string, LightSpec>();
      const top = ranked[0] ? lightChoice(await models(api, ranked[0]), lights.get(ranked[0])) : null;
      const suggestion = ranked[0] && top?.model ? { provider: ranked[0], model: top.model.id, modelLabel: top.model.label, thinking: top.thinking } : null;
      return { providers: options, current, suggestion, models: listed.map((m) => ({ id: m.id, label: m.label })) };
    },

    subscribe(api: Api, push: (rows: RequestRow[]) => void, signal: AbortSignal) {
      if (signal.aborted) return;
      subscribers.add(push);
      signal.addEventListener("abort", () => subscribers.delete(push));
      push(list());
      void reconcile(api);
    },

    async refresh(api: Api) {
      // A pass already running may have read GitHub before the user's change: wait for it, then run a fresh one.
      if (reconciling) await reconciling;
      await reconcile(api);
    },
  };
}
export type Intake = ReturnType<typeof createIntake>;
