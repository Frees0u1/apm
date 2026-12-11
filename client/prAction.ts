// The review card's Approve / Accept / approve-as-comment. The query cache keeps what the server says; an action the
// user took is recorded here and laid over that data when the board renders, until the server shows its result (or the
// PR moved on, or a refusal), so a refetch that is still behind cannot bring the card back. Pure and node-importable
// (no react-native), so test/pr-action.test.ts runs it.
import type { Pr } from "../shared/contracts.ts";

export type PrActKind = "accept" | "own" | "approve";
export type PrAct = { kind: PrActKind; headSha: string };
export type PrList = { prs: Pr[]; errors: { repo: string; message: string }[]; overseers: { repo: string; agentId: string }[] };

// One mutation key per PR, so the error outlives the card: a card that moves to Pending merge and back remounts.
export const prActKey = (repo: string, number: number) => ["apm", "pr-act", repo, number] as const;

// What the board shows once the action has landed: Approve and the own comment put the PR in Pending merge; Accept
// makes the design ready and its label Working, which prColumn puts in Working.
export function optimisticPr(pr: Pr, kind: PrActKind): Pr {
  return kind === "accept" ? { ...pr, draft: false, column: "working" } : { ...pr, column: "merge" };
}

// The server data is behind for as long as the engine's cached snapshot can be (server/agents.ts: 15 minutes).
export const APPLIED_TTL_MS = 15 * 60_000;

type Applied = { kind: PrActKind; headSha: string; at: number };
const keyOf = (p: { repo: string; number: number }) => `${p.repo}#${p.number}`;

// Still to be shown: the PR is on the commit the user acted on, the server has not shown the result yet, and the
// action is not older than the data can lag.
const pending = (pr: Pr, a: Applied, now: number) => {
  const want = optimisticPr(pr, a.kind);
  return pr.headSha === a.headSha && now - a.at < APPLIED_TTL_MS && !(pr.column === want.column && pr.draft === want.draft);
};

export function createApplied() {
  const records = new Map<string, Applied>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => { version++; listeners.forEach((f) => f()); };
  return {
    subscribe: (f: () => void) => { listeners.add(f); return () => void listeners.delete(f); },
    version: () => version,
    // The action starts: the card shows its result from now on.
    add(pr: Pr, kind: PrActKind, now = Date.now()) {
      records.set(keyOf(pr), { kind, headSha: pr.headSha, at: now });
      changed();
    },
    // The action was refused: the card is whatever the server says.
    drop(pr: { repo: string; number: number }) {
      if (records.delete(keyOf(pr))) changed();
    },
    // The server data with the recorded actions laid over it.
    overlay<T extends { prs: Pr[] }>(list: T, now = Date.now()): T {
      if (!records.size) return list;
      return { ...list, prs: list.prs.map((p) => { const a = records.get(keyOf(p)); return a && pending(p, a, now) ? optimisticPr(p, a.kind) : p; }) };
    },
    // Forgets the actions the server data has caught up with, or that no longer apply (result shown, head moved, PR
    // gone, expired): a later change on the server, such as a dismissed approval, then shows as it is.
    settle(list: { prs: Pr[] }, now = Date.now()) {
      const byKey = new Map(list.prs.map((p) => [keyOf(p), p]));
      let any = false;
      for (const [k, a] of records) {
        const p = byKey.get(k);
        if (!p || !pending(p, a, now)) { records.delete(k); any = true; }
      }
      if (any) changed();
    },
  };
}

export const applied = createApplied();
