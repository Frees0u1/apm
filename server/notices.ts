// Opt-in push notifications from webhook bursts (docs/board.md "Live updates"). A burst only says "look again": every
// notice comes from a fresh GitHub read compared with the previous one, never from the delivery's payload.
import { ignore } from "../shared/ignore.mjs";
import { renderNotify } from "../shared/notify-events.mjs";

// `event`, `vars`, `ref` and `key` are what `apm-flow notify emit` records (the catalog event, workflow/spec/notify.md);
// `title` and `body` are the text the same notice has when the record cannot be made (as the catalog template words it);
// otherwise the Paseo notice carries the text of the log entry. `key` is the merge key.
export type Notice = {
  event: "pr.ready" | "pr.merged" | "issue.blocked";
  vars: { subject: string; needed?: string };
  ref: { kind: "issue" | "pr"; number: number };
  title: string;
  body: string;
  key: string;
};
type Sent = Notice & { open: { type: "screen"; screenId: string; params: Record<string, string> } };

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
  // Records the notice in the notification log and returns its channel: "off", "inbox", "push", or null when the merge key
  // collapsed it, with the title and message the log holds. The Paseo notice goes out only for "push", with that text.
  // Rejects when the record cannot be made.
  record(repo: string, n: Notice): Promise<{ channel: string | null; title: string; message: string }>;
  notify(n: Sent): Promise<unknown>;
  language(): string;
  log(m: string): void;
  now(): number;
  wait(ms: number): Promise<void>;
};

// The shortest time between the starts of two reads of one repository. Webhook bursts inside it share one read at its end.
export const NOTICE_MIN_INTERVAL_MS = 10_000;

const ref = (kind: "issue" | "pr", number: number): Notice["ref"] => ({ kind, number });

// The notices a change between two reads calls for, and the PRs that left the list (the caller confirms those merged).
export function diffNotices(repo: string, prev: Snapshot, next: Snapshot, tag = "en"): { notices: Notice[]; gone: Snapshot["prs"] } {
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
      const vars = { subject: p.title };
      const r = ref("pr", p.number);
      const { title, message } = renderNotify("pr.ready", { ...vars, ref: r }, tag);
      notices.push({ event: "pr.ready", vars, ref: r, title, body: message, key: `${repo}#${p.number}:ready:${p.headSha}${suffix}` });
    }
  }
  const was = new Set(prev.blocked.map((b) => b.number));
  for (const b of next.blocked) {
    if (!was.has(b.number)) {
      const vars = { subject: b.title, ...(b.needed ? { needed: b.needed } : {}) };
      const r = ref("issue", b.number);
      const { title, message } = renderNotify("issue.blocked", { ...vars, ref: r }, tag);
      notices.push({ event: "issue.blocked", vars, ref: r, title, body: message, key: `${repo}#${b.number}:blocked:${b.at}` });
    }
  }
  const now = new Set(next.prs.map((p) => p.number));
  return { notices, gone: prev.prs.filter((p) => !now.has(p.number)) };
}

export function createNotices(deps: NoticeDeps) {
  const last = new Map<string, Snapshot>();
  // Each notice opens the screen with its own `notifications` value, so a second notice opens it again.
  let nonce = Date.now();
  // Per repository: one read at a time, when it started, and one waiting read that stands for every newer call.
  const running = new Map<string, Promise<void>>();
  const startedAt = new Map<string, number>();
  const waiting = new Map<string, Promise<void>>();

  async function run(repo: string) {
    let next: Snapshot;
    try { next = await deps.read(repo); } catch (e) { deps.log(`notices ${repo}: ${(e as Error).message}`); return; }
    // Turned off while the read ran: keep nothing, so turning it on again starts from a fresh first read.
    if (!(await deps.enabled())) { last.delete(repo); return; }
    const prev = last.get(repo);
    last.set(repo, next);
    if (!prev) return;
    const tag = deps.language();
    const { notices, gone } = diffNotices(repo, prev, next, tag);
    for (const p of gone) {
      try {
        if (await deps.merged(repo, p.number)) {
          const vars = { subject: p.title };
          const r = ref("pr", p.number);
          const { title, message } = renderNotify("pr.merged", { ...vars, ref: r }, tag);
          notices.push({ event: "pr.merged", vars, ref: r, title, body: message, key: `${repo}#${p.number}:merged:${p.headSha}` });
        }
      } catch (e) { deps.log(`notices ${repo}#${p.number}: ${(e as Error).message}`); }
    }
    for (const n of notices) {
      try {
        // A notice is best effort: when the record cannot be made (no checkout, a CLI without `notify emit`), it goes out as a push.
        let rec: Awaited<ReturnType<NoticeDeps["record"]>> = { channel: "push", title: n.title, message: n.body };
        try { rec = await deps.record(repo, n); } catch (e) { deps.log(`notification record ${n.key}: ${(e as Error).message}`); }
        if (rec.channel === "push") await deps.notify({ ...n, title: rec.title, body: rec.message, open: { type: "screen", screenId: "apm", params: { repo, notifications: String(++nonce) } } });
      } catch (e) { deps.log(`notification: ${(e as Error).message}`); }
    }
  }

  function start(repo: string): Promise<void> {
    startedAt.set(repo, deps.now());
    const p = run(repo).finally(() => { if (running.get(repo) === p) running.delete(repo); });
    running.set(repo, p);
    return p;
  }

  // Milliseconds until the repository may be read again: the interval counts from the start of its previous read. The
  // wall clock can step back, so the wait never exceeds one interval.
  const untilNext = (repo: string) => {
    const at = startedAt.get(repo);
    return at === undefined ? 0 : Math.min(at + NOTICE_MIN_INTERVAL_MS - deps.now(), NOTICE_MIN_INTERVAL_MS);
  };

  async function onChange(repo: string): Promise<void> {
    if (!(await deps.enabled())) { last.delete(repo); return; }
    const queued = waiting.get(repo);
    if (queued) return queued;
    const busy = running.get(repo);
    if (!busy && untilNext(repo) <= 0) return start(repo);
    // One waiting read stands for every newer call: it starts when the running read ended and the interval has passed.
    const p = (async () => {
      let on = false;
      try {
        if (busy) await busy.catch((e) => ignore("the earlier read reports its own failure; this one only waits for it to end", e));
        const left = untilNext(repo);
        if (left > 0) await deps.wait(left);
        on = await deps.enabled();
      } finally {
        waiting.delete(repo);
      }
      // Turned off while it waited: no read, nothing kept. The read starts in the same tick as the delete above.
      if (!on) { last.delete(repo); return; }
      return start(repo);
    })();
    waiting.set(repo, p);
    return p;
  }
  // Notifications or the listener went off: forget every saved state, so the next read after turning them on only records.
  const clear = () => last.clear();
  return { onChange, clear };
}
