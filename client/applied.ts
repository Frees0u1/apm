// Every board write (an issue move, a reply that unblocks, Start, a Manual toggle, a review card's Approve / Accept /
// approve-as-comment) is recorded here and laid over the server's list when the board renders, until the server shows
// its result (or the item is gone, or the write was refused, or it is older than the data can lag). The query cache keeps
// only what the server says, so a refetch that is still behind cannot bring a card back. Pure and node-importable
// (no react-native), so test/applied.test.ts runs it.
import type { Issue, Pr } from "../shared/contracts.ts";

export type PrActKind = "accept" | "own" | "approve";
export type PrAct = { kind: PrActKind; headSha: string };
export type PrList = { prs: Pr[]; errors: { repo: string; message: string }[]; overseers: { repo: string; agentId: string }[] };
export type IssueList = { issues: Issue[] };

// One mutation key per PR, so the error outlives the card: a card that moves to Pending merge and back remounts.
export const prActKey = (repo: string, number: number) => ["apm", "pr-act", repo, number] as const;

// What the board shows once the action has landed: Approve and the own comment put the PR in Pending merge; Accept
// makes the design ready and its label Working, which prColumn puts in Working.
export function optimisticPr(pr: Pr, kind: PrActKind): Pr {
  return kind === "accept" ? { ...pr, draft: false, column: "working" } : { ...pr, column: "merge" };
}

// The server data is behind for as long as the engine's cached snapshot can be (server/agents.ts: 15 minutes).
export const APPLIED_TTL_MS = 15 * 60_000;

// What the server must show: an issue's state label and/or Manual flag, a PR's action (pinned to the head the user
// acted on) or Manual flag.
export type IssueWant = { state?: string | null; manual?: boolean };
export type PrWant = { act?: PrAct; manual?: boolean };
type Body = { at: number } & ({ on: "issue"; want: IssueWant } | { on: "pr"; want: PrWant });
type Record_ = Body & { id: number };

const keyOf = (on: "issue" | "pr", x: { repo: string; number: number }) => `${on}:${x.repo}#${x.number}`;

const issueShown = (i: Issue, w: IssueWant) => (w.state === undefined || i.state === w.state) && (w.manual === undefined || i.manual === w.manual);
const showIssue = (i: Issue, w: IssueWant): Issue => ({ ...i, ...(w.state !== undefined ? { state: w.state } : {}), ...(w.manual !== undefined ? { manual: w.manual } : {}) });

const prShown = (p: Pr, w: PrWant) => {
  const a = w.act ? optimisticPr(p, w.act.kind) : null;
  return (!a || (p.column === a.column && p.draft === a.draft)) && (w.manual === undefined || p.manual === w.manual);
};
const showPr = (p: Pr, w: PrWant): Pr => {
  const a = w.act ? optimisticPr(p, w.act.kind) : p;
  return w.manual !== undefined ? { ...a, manual: w.manual } : a;
};

// Still to be shown: the server has not shown the result yet, the write is not older than the data can lag, and a PR
// action is still on the commit the user acted on.
const pendingIssue = (i: Issue, r: Record_ & { on: "issue" }, now: number) => now - r.at < APPLIED_TTL_MS && !issueShown(i, r.want);
const pendingPr = (p: Pr, r: Record_ & { on: "pr" }, now: number) =>
  now - r.at < APPLIED_TTL_MS && (!r.want.act || p.headSha === r.want.act.headSha) && !prShown(p, r.want);

export function createApplied() {
  const records = new Map<string, Record_>();
  const listeners = new Set<() => void>();
  let version = 0;
  let nextId = 1;
  const changed = () => { version++; listeners.forEach((f) => f()); };
  // The newest write on an item replaces an older one; the id lets a refusal drop only its own record.
  const put = (key: string, r: Body) => {
    const id = nextId++;
    records.set(key, { ...r, id } as Record_);
    changed();
    return id;
  };
  const settleOf = <T extends { repo: string; number: number }>(on: "issue" | "pr", items: T[], pending: (x: T, r: Record_, now: number) => boolean, now: number) => {
    const byKey = new Map(items.map((x) => [keyOf(on, x), x]));
    let any = false;
    for (const [k, r] of records) {
      if (r.on !== on) continue;
      const x = byKey.get(k);
      if (!x || !pending(x, r, now)) { records.delete(k); any = true; }
    }
    if (any) changed();
  };
  return {
    subscribe: (f: () => void) => { listeners.add(f); return () => void listeners.delete(f); },
    version: () => version,
    // A write starts: the card shows its result from now on. The returned id is what `drop` takes.
    issue(i: { repo: string; number: number }, want: IssueWant, now = Date.now()) { return put(keyOf("issue", i), { on: "issue", want, at: now }); },
    pr(p: { repo: string; number: number }, want: PrWant, now = Date.now()) { return put(keyOf("pr", p), { on: "pr", want, at: now }); },
    // The write was refused: the card is whatever the server says. A newer write on the same item stays.
    drop(id: number | undefined) {
      for (const [k, r] of records) if (r.id === id) { records.delete(k); changed(); return; }
    },
    // The server data with the recorded writes laid over it.
    overlayIssues<T extends IssueList>(list: T, now = Date.now()): T {
      if (!records.size) return list;
      return { ...list, issues: list.issues.map((i) => { const r = records.get(keyOf("issue", i)); return r?.on === "issue" && pendingIssue(i, r, now) ? showIssue(i, r.want) : i; }) };
    },
    overlayPrs<T extends { prs: Pr[] }>(list: T, now = Date.now()): T {
      if (!records.size) return list;
      return { ...list, prs: list.prs.map((p) => { const r = records.get(keyOf("pr", p)); return r?.on === "pr" && pendingPr(p, r, now) ? showPr(p, r.want) : p; }) };
    },
    // Forgets the writes the server data has caught up with, or that no longer apply (result shown, head moved, item
    // gone, expired): a later change on the server, such as a dismissed approval, then shows as it is.
    settleIssues(list: IssueList, now = Date.now()) { settleOf("issue", list.issues, (x, r, n) => r.on === "issue" && pendingIssue(x, r, n), now); },
    settlePrs(list: { prs: Pr[] }, now = Date.now()) { settleOf("pr", list.prs, (x, r, n) => r.on === "pr" && pendingPr(x, r, n), now); },
  };
}

export const applied = createApplied();
