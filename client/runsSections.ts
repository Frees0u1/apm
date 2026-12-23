// The request lifecycle for the on-demand Runs sections (client/useRunsPaging.ts owns the React wiring).
// A framework-free tracker: every ordering decision runs here, so node tests can drive the repository-switch and
// live-tick orderings with deferred answers. A late answer writes nothing: the repository, filter, or page base
// moved on while the request ran. The history base is the live feed's attention set: a run that leaves attention
// between pages would otherwise vanish from the history pages, so the pages start over.
import { isCurrent, joinPage, rowOfRecord, type RunFilter, type RunRow, type SectionAsk } from "../shared/contracts.ts";

export type PageResult = { runs: RunRow[]; more: number; cursor: string | null; restarted?: boolean };
export type FetchRunsSections = {
  attentionPage(repo: string): Promise<PageResult>;
  runsPage(repo: string, before?: string): Promise<PageResult>;
  runRecord(repo: string, run: string): Promise<unknown>;
};
export type SectionSnap = { runs: RunRow[]; more: number; cursor: string | null; loading: boolean; error: string | null };
export type SectionsSnap = { attention: SectionSnap | null; history: SectionSnap | null };

type Tracked = SectionSnap & { forAsk: SectionAsk };

const bare = (forAsk: SectionAsk): Tracked => ({ forAsk, runs: [], more: 0, cursor: null, loading: true, error: null });
const shown = (s: Tracked | null): SectionSnap | null =>
  s === null ? null : { runs: s.runs, more: s.more, cursor: s.cursor, loading: s.loading, error: s.error };

export function createRunsTracker(fetch: FetchRunsSections, emit: (snap: SectionsSnap) => void, formatError: (e: unknown) => string) {
  let cur: SectionAsk = { repo: "", filter: "active", base: "" };
  let liveIds: Set<string> = new Set();
  let attention: Tracked | null = null;
  let history: Tracked | null = null;
  let dead = false;
  const push = () => { if (!dead) emit({ attention: shown(attention), history: shown(history) }); };

  // A dropped first-page answer clears its loading placeholder, so the next select reads again under the new key.
  const dropAttention = (req: SectionAsk) => {
    if (attention?.forAsk === req) {
      attention = null;
      push();
    }
  };
  const dropHistory = (req: SectionAsk) => {
    if (history?.forAsk === req) {
      history = null;
      push();
    }
  };
  const settleAttention = (req: SectionAsk, page: PageResult) => {
    if (!isCurrent(req, cur)) {
      dropAttention(req);
      return;
    }
    attention = { forAsk: req, runs: [...page.runs], more: page.more, cursor: page.cursor, loading: false, error: null };
    push();
  };
  const failAttention = (req: SectionAsk, e: unknown) => {
    if (!isCurrent(req, cur)) {
      dropAttention(req);
      return;
    }
    attention = { ...bare(req), loading: false, error: formatError(e) };
    push();
  };
  const settleHistory = (req: SectionAsk, page: PageResult) => {
    // Join against the live ids as of the answer, not the request: a live tick while the first page loads neither
    // drops its answer nor sends the request twice.
    if (!isCurrent(req, cur)) {
      dropHistory(req);
      return;
    }
    history = { forAsk: req, runs: joinPage([], [...page.runs], page.restarted, liveIds), more: page.more, cursor: page.cursor, loading: false, error: null };
    push();
  };
  const failHistory = (req: SectionAsk, e: unknown) => {
    if (!isCurrent(req, cur)) {
      dropHistory(req);
      return;
    }
    history = { ...bare(req), loading: false, error: formatError(e) };
    push();
  };

  return {
    // The current view: repository, filter, history base, and live ids as of this render. Exactly one request runs
    // per section and key: a repeat call while one is in flight, or after it settled, reads nothing again.
    select(repo: string, filter: RunFilter, base: string, ids: Set<string>) {
      cur = { repo, filter, base };
      liveIds = ids;
      if (attention !== null && attention.forAsk.repo !== repo) attention = null;
      if (history !== null && (history.forAsk.repo !== repo || history.forAsk.base !== base)) history = null;
      if (filter === "attention" && attention === null) {
        const req: SectionAsk = { repo, filter, base };
        attention = bare(req);
        push();
        void fetch.attentionPage(repo).then(
          (p) => settleAttention(req, p),
          (e) => failAttention(req, e),
        );
      }
      if (filter === "all" && history === null) {
        const req: SectionAsk = { repo, filter, base };
        history = bare(req);
        push();
        void fetch.runsPage(repo).then(
          (p) => settleHistory(req, p),
          (e) => failHistory(req, e),
        );
      }
    },
    showMore() {
      const h = history;
      if (cur.filter !== "all" || !h || h.loading || h.forAsk.base !== cur.base || (h.cursor === null && h.runs.length > 0)) return;
      const req = h.forAsk;
      const before = h.cursor ?? undefined;
      history = { ...h, loading: true, error: null };
      push();
      void fetch.runsPage(req.repo, ...(before ? [before] : [])).then(
        (p) => {
          if (!isCurrent(req, cur)) return;
          history = { forAsk: req, runs: joinPage(h.runs, [...p.runs], p.restarted, liveIds), more: p.more, cursor: p.cursor, loading: false, error: null };
          push();
        },
        (e) => {
          if (!isCurrent(req, cur)) return;
          history = { ...h, loading: false, error: formatError(e) };
          push();
        },
      );
    },
    // Retry the visible section: drop its rows so the next select reads them again.
    retry() {
      if (cur.filter === "attention") attention = null;
      else if (cur.filter === "all") history = null;
    },
    // A deep link outside the lists reads its run. The request captures the repository: an answer that arrives
    // after a repository switch writes nothing and consumes no nonce in the new repository. After dispose it writes nothing at all.
    deepLink(repo: string, run: string, nonce: number, onRow: (r: RunRow) => void, onSettled: (nonce: number) => void) {
      void fetch.runRecord(repo, run).then(
        (record) => {
          if (dead || repo !== cur.repo) return;
          const row = rowOfRecord(record as Record<string, unknown>);
          if (row) onRow(row);
          onSettled(nonce);
        },
        () => { if (!dead && repo === cur.repo) onSettled(nonce); },
      );
    },
    dispose() {
      dead = true;
    },
  };
}
