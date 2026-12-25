// The state and helpers the intake modules share (docs/design.md section 6): one context per createIntake call. The
// modules get its maps by reference and never copy them. Types, META_KEY, metaOf and the message constants live here, so
// no module imports from server/intake.ts.
import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import {
  ISSUE_CARD_KIND, reconcileTypeDiscrepancy, stripMarkers,
  type Answer, type IssueCard, type RequestImage, type RequestRow, type Settings, type TypeDiscrepancy, type Workflow,
} from "../shared/contracts.ts";
import type { LightSpec } from "./drafting-agent.ts";
import type { RepoFormats } from "./formats.ts";
import { createIntakeGitHub, type SyncedIssue } from "./intake-github.ts";

export type Api = Pick<PaseoApi, "agents" | "providers" | "workspaces">;
export type Entry = Awaited<ReturnType<PaseoAgentHandle["timeline"]["refetch"]>>["entries"][number];
export type Outcome = { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string };
export type Notice = { title: string; body: string; key?: string; open?: { type: "screen"; screenId: string; params?: Record<string, string> }; data?: Record<string, string> };

export type IntakeDeps = {
  gh(args: string[], input?: string): Promise<string>;
  login(): Promise<string>;
  settings(): Promise<Settings>;
  workflow(repo: string): Promise<Workflow>;
  formats(repo: string): Promise<RepoFormats>;
  notify(n: Notice): Promise<unknown>;
  // The shared Paseo workspace (`APM/draft-request` in `<repo>/agents`) and its empty directory (`<state>/requests`)
  // every request agent of `repo` starts in. Throws when the workspace cannot be made; never falls back to a bare folder.
  draftWorkspace(repo: string): Promise<{ workspaceId: string; cwd: string }>;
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

export const USED_TOOL = "The agent used a tool; nothing was filed";
export const NOT_APPLIED = "Not applied, please say it again.";

export function createIntakeContext(deps: IntakeDeps) {
  // One worker per request: the filing path, the hook and the reconcile chain on this map; the reconcile skips held ids.
  const inflight = new Map<string, Promise<void>>();
  // The Requests list, a view rebuilt from the agents' metadata by every reconcile.
  const rows = new Map<string, RequestRow>();
  // Live GitHub status for submitted issues, kept separate from meta.state (which records the start-state guard).
  const synced = new Map<string, SyncedIssue>();
  const github = createIntakeGitHub(deps);
  const syncVer = new Map<string, number>();
  // Monotonic and never reset, so a pruned-then-recreated key cannot match an old snapshot version.
  let syncClock = 0;
  const issueKey = (repo: string, number: number) => `${repo.toLowerCase()}#${number}`;
  const setSynced = (repo: string, number: number, next: SyncedIssue) => {
    const key = issueKey(repo, number);
    syncVer.set(key, ++syncClock);
    synced.set(key, next);
  };
  // Cleared requests, with their repository and the attempt that was cleared, for a pass that read the agents before the clear was saved.
  const cleared = new Map<string, { repo: string; attempt: number }>();
  const subscribers = new Set<(rows: RequestRow[]) => void>();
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

  const rowOf = (id: string) => {
    const row = rows.get(id);
    if (!row) throw new Error("This request is no longer listed. Open the Requests list to refresh it.");
    return row;
  };

  // A repository left the settings: its rows, synced issues, versions and cleared marks go, whatever the case of its name.
  const forgetRepo = (repo: string) => {
    const want = repo.toLowerCase();
    let dropped = false;
    for (const [id, r] of [...rows]) if (r.repo.toLowerCase() === want) { rows.delete(id); dropped = true; }
    for (const map of [synced, syncVer]) for (const k of [...map.keys()]) if (k.startsWith(`${want}#`)) map.delete(k);
    for (const [id, c] of [...cleared]) if (c.repo.toLowerCase() === want) cleared.delete(id);
    // An open Requests list stops showing the repository's requests.
    if (dropped) publish();
  };

  return { deps, github, inflight, rows, synced, syncVer, cleared, subscribers, log, iso, issueKey, setSynced, hold, list, publish, setRow, save, tell, card, note, rowOf, forgetRepo };
}
export type IntakeContext = ReturnType<typeof createIntakeContext>;
