// Reconcile (docs/design.md section 6.4 step 8): rebuild the Requests list from the agents' metadata, resume work a restart
// cut short, and sync the live state of submitted issues. lastApi and reconciling live here only; others read them
// through functions.
import type { PaseoAgent } from "@getpaseo/client";
import { FILING_TIMEOUT_MS, reconcileTypeDiscrepancy, REQUEST_TTL_MS } from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import { sameName } from "../shared/helpers.mjs";
import type { IntakeAgent } from "./intake-agent.ts";
import { META_KEY, metaOf, type Api, type IntakeContext, type RequestMeta } from "./intake-context.ts";
import type { IntakeFiling } from "./intake-filing.ts";

export function createIntakeReconcile(ctx: IntakeContext, agent: IntakeAgent, filing: IntakeFiling) {
  const { deps, log, rows, synced, syncVer, inflight, cleared, issueKey, setRow, publish, save, hold } = ctx;
  const { findFiled, fetchSubmitted } = ctx.github;
  const { readTurn, settle, fail, follow, guarded } = agent;
  const { file, apply } = filing;
  let lastApi: Api | null = null;
  let reconciling: Promise<void> | null = null;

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
      if (!meta || !sameName(meta.repo, repo)) continue;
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
        for (const r of rows.values()) if (sameName(r.repo, repo)) seen.add(r.id);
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
        // A cleared request stays out, also when this pass listed its agents before the clear was saved.
        if (meta.cleared || (cleared.get(meta.id)?.attempt ?? 0) >= meta.attempt) continue;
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
              const existing = await findFiled(meta).catch((e) => { ignore("filed-issue lookup failed; the request returns to preview", e); return null; });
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
              const turn = await readTurn(h, null).catch((e) => { ignore("turn unreadable after a restart; the draft stays as it is", e); return null; });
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
          const turn = await readTurn(h, null).catch((e) => { ignore("turn unreadable after a restart; no change turn is applied", e); return null; });
          if (turn?.turnId && turn.turnId !== meta.appliedTurnId) void hold(meta.id, () => apply(h, meta, turn.turnId, { kind: "completed" }));
        }
      }
    }
    // A repository removed while this pass listed agents, or while a held worker ran, leaves nothing behind.
    const listed = new Set((await deps.settings()).repos.map((r) => r.toLowerCase()));
    for (const [id, r] of [...rows]) if (!listed.has(r.repo.toLowerCase()) || (!seen.has(id) && !inflight.has(id))) rows.delete(id);
    for (const [id, c] of [...cleared]) if (!listed.has(c.repo.toLowerCase())) cleared.delete(id);
    const liveKeys = new Set([...rows.values()].filter((r) => r.number != null).map((r) => issueKey(r.repo, r.number!)));
    for (const key of [...synced.keys()]) {
      if (!liveKeys.has(key)) {
        synced.delete(key);
      }
    }
    // Versions go with their issue; syncClock stays monotonic, so a key made again never matches an old snapshot.
    for (const key of [...syncVer.keys()]) if (!liveKeys.has(key)) syncVer.delete(key);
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

  // The pass that is running, so a refresh can wait for it.
  const running = () => reconciling;

  return { agentsOf, newestAttempts, reconcile, touch, running };
}
export type IntakeReconcile = ReturnType<typeof createIntakeReconcile>;
