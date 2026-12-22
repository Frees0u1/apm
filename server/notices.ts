// Opt-in push notifications from webhook bursts (docs/board.md "Live updates"). A burst only says "look again": every
// notice comes from a fresh GitHub read compared with the previous one, never from the delivery's payload.
import { ignore } from "../shared/ignore.mjs";

type Notice = { title: string; body: string; key: string; open: { type: "screen"; screenId: string; params: Record<string, string> } };

// What one read of a repository keeps: open PRs (ready = open, not a draft, checks and verdict pass, waiting on the
// maintainer) and issues in the blocked state with the first line of what they need.
export type Snapshot = {
  prs: { number: number; title: string; headSha: string; ready: boolean; verdictAt?: string | null; verdictRun?: string | null }[];
  blocked: { number: number; title: string; needed: string | null; at: string }[];
};

const REPORT_BLOCK = /```apm-report\r?\n([\s\S]*?)\r?\n```/g;
const VERIFIER_DONE = new Set(["pass", "fail", "needs-user"]);

// Newest trusted verifier report for `headSha` from snapshot comments: ignores reviewer, implementer, and untrusted comments.
export function latestVerifierVerdict(
  comments: { body: string; at?: string; login?: string }[],
  headSha: string,
  trusted: ReadonlySet<string>,
): { at: string | null; run: string | null } | null {
  if (!headSha || !comments.length) return null;
  let last: { at: string | null; run: string | null } | null = null;
  const sorted = [...comments].sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
  for (const c of sorted) {
    const login = (c.login ?? "").toLowerCase().replace(/\[bot\]$/, "");
    if (!login || (!trusted.has(login) && !trusted.has((c.login ?? "").toLowerCase()))) continue;
    const blocks = [...c.body.matchAll(REPORT_BLOCK)];
    const raw = blocks.at(-1)?.[1];
    if (!raw) continue;
    let report: { role?: unknown; status?: unknown; head?: unknown; run?: unknown };
    try {
      report = JSON.parse(raw);
    } catch (e) {
      ignore("a report line that is not JSON is skipped", e);
      continue;
    }
    if (report?.role !== "verifier" || typeof report.status !== "string" || !VERIFIER_DONE.has(report.status)) continue;
    if (report.head === headSha) {
      last = { at: c.at ?? null, run: typeof report.run === "string" ? report.run : null };
    }
  }
  return last;
}

export type NoticeDeps = {
  enabled(): Promise<boolean>;
  read(repo: string): Promise<Snapshot>;
  merged(repo: string, number: number): Promise<boolean>;
  notify(n: Notice): Promise<unknown>;
  log(m: string): void;
};

const open = (repo: string, number: number): Notice["open"] => ({ type: "screen", screenId: "apm", params: { repo, issue: String(number) } });

// The notices a change between two reads calls for, and the PRs that left the list (the caller confirms those merged).
export function diffNotices(repo: string, prev: Snapshot, next: Snapshot): { notices: Notice[]; gone: Snapshot["prs"] } {
  const notices: Notice[] = [];
  const before = new Map(prev.prs.map((p) => [p.number, p]));
  for (const p of next.prs) {
    const was = before.get(p.number);
    const sameVerdict = was && (was.verdictRun || p.verdictRun)
      ? was.verdictRun === p.verdictRun
      : was && (was.verdictAt || p.verdictAt)
        ? was.verdictAt === p.verdictAt
        : true;
    if (p.ready && !(was?.ready && was.headSha === p.headSha && sameVerdict)) {
      const suffix = p.verdictRun ? `:${p.verdictRun}` : p.verdictAt ? `:${p.verdictAt}` : "";
      notices.push({ title: "Ready for approval", body: `#${p.number} ${p.title}`, key: `${repo}#${p.number}:ready:${p.headSha}${suffix}`, open: open(repo, p.number) });
    }
  }
  const was = new Set(prev.blocked.map((b) => b.number));
  for (const b of next.blocked) {
    if (!was.has(b.number)) {
      notices.push({ title: "Blocked", body: b.needed ? `#${b.number} ${b.needed}` : `#${b.number} ${b.title}`, key: `${repo}#${b.number}:blocked:${b.at}`, open: open(repo, b.number) });
    }
  }
  const now = new Set(next.prs.map((p) => p.number));
  return { notices, gone: prev.prs.filter((p) => !now.has(p.number)) };
}

export function createNotices(deps: NoticeDeps) {
  const last = new Map<string, Snapshot>();
  // Per repository: one read at a time, and one waiting call stands for every newer one.
  const running = new Map<string, Promise<void>>();
  const waiting = new Set<string>();

  async function run(repo: string) {
    let next: Snapshot;
    try { next = await deps.read(repo); } catch (e) { deps.log(`notices ${repo}: ${(e as Error).message}`); return; }
    // Turned off while the read ran: keep nothing, so turning it on again starts from a fresh first read.
    if (!(await deps.enabled())) { last.delete(repo); return; }
    const prev = last.get(repo);
    last.set(repo, next);
    if (!prev) return;
    const { notices, gone } = diffNotices(repo, prev, next);
    for (const p of gone) {
      try {
        if (await deps.merged(repo, p.number)) notices.push({ title: "Merged", body: `#${p.number} ${p.title}`, key: `${repo}#${p.number}:merged:${p.headSha}`, open: open(repo, p.number) });
      } catch (e) { deps.log(`notices ${repo}#${p.number}: ${(e as Error).message}`); }
    }
    for (const n of notices) {
      try { await deps.notify(n); } catch (e) { deps.log(`notification: ${(e as Error).message}`); }
    }
  }

  async function onChange(repo: string): Promise<void> {
    if (!(await deps.enabled())) { last.delete(repo); return; }
    const busy = running.get(repo);
    if (busy) {
      if (waiting.has(repo)) return busy;
      waiting.add(repo);
      await busy.catch((e) => ignore("the earlier read reports its own failure; this one only waits for it to end", e));
      waiting.delete(repo);
    }
    const p = run(repo).finally(() => { if (running.get(repo) === p) running.delete(repo); });
    running.set(repo, p);
    return p;
  }
  // Notifications or the listener went off: forget every saved state, so the next read after turning them on only records.
  const clear = () => last.clear();
  return { onChange, clear };
}
