// The commands the board's RPCs call (docs/design.md section 6): draft commands act on a request before or while it is
// filed (submit to clear); filed-issue commands act on the issue it became (undo to onTurn). Each runs under hold(id).
import type { PaseoAgent, PaseoAgentHandle } from "@getpaseo/client";
import { FILING_TIMEOUT_MS, typeDiscrepancyOf, type RequestImage, type TypeDiscrepancy } from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import type { IntakeAgent } from "./intake-agent.ts";
import { metaOf, NOT_APPLIED, type Api, type IntakeContext, type Outcome, type RequestMeta } from "./intake-context.ts";
import type { IntakeFiling } from "./intake-filing.ts";
import type { IntakeReconcile } from "./intake-reconcile.ts";

export function createDraftCommands(ctx: IntakeContext, agent: IntakeAgent, filing: IntakeFiling, rec: IntakeReconcile) {
  const { deps, log, rows, cleared, iso, setRow, publish, save, hold, rowOf } = ctx;
  const { findFiled } = ctx.github;
  const { start, fresh, fail, follow, guarded } = agent;
  const { file } = filing;
  const { agentsOf, newestAttempts, touch } = rec;

  async function repoOf(input: { repo?: string; cwd?: string }): Promise<string> {
    const { repos } = await deps.settings();
    const want = input.repo ?? (input.cwd ? await deps.remoteOf(input.cwd) : null);
    const repo = want ? repos.find((r) => r.toLowerCase() === want.toLowerCase()) : undefined;
    if (!repo) throw new Error(input.repo || !input.cwd ? `${want ?? "That repository"} is not on the board` : "This workspace is not a checkout of a repository on the APM board");
    return repo;
  }

  return {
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
          cleared.set(id, { repo: meta.repo, attempt: meta.attempt });
          if (!newest.agent.archivedAt) await h.archive().catch((e) => log(`archive: ${(e as Error).message}`));
        }
        await deps.discard?.(id).catch((e) => log(`discard: ${(e as Error).message}`));
        rows.delete(id);
        publish();
      });
      if (refused) throw new Error(refused);
    },
  };
}

export function createFiledCommands(ctx: IntakeContext, agent: IntakeAgent, filing: IntakeFiling, rec: IntakeReconcile) {
  const { deps, log, rows, setRow, setSynced, save, hold, rowOf } = ctx;
  const { getIssue, patch, closeIssue, observeType } = ctx.github;
  const { fresh, fail, readTurn, settle } = agent;
  const { apply } = filing;
  const { touch } = rec;

  return {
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
  };
}
