// The review card's Approve / Accept / approve-as-comment, shown at once in the ["apm","prs"] cache and rolled back
// when GitHub refuses. Pure and node-importable (no react-native), so test/pr-action.test.ts runs it.
import type { QueryClient } from "@tanstack/react-query";
import type { Pr } from "../shared/contracts.ts";

export type PrActKind = "accept" | "own" | "approve";
export type PrAct = { kind: PrActKind; headSha: string };
export type PrList = { prs: Pr[]; errors: { repo: string; message: string }[]; overseers: { repo: string; agentId: string }[] };

// One mutation key per PR, so the error outlives the card: a card that moves to Pending merge and back remounts.
export const prActKey = (repo: string, number: number) => ["apm", "pr-act", repo, number] as const;

// What the board would show after a refetch if the action lands: Approve and the own comment put the PR in Pending
// merge; Accept makes the design ready and its label Working, which prColumn puts in Working. The state label is left
// to the refetch.
export function optimisticPr(pr: Pr, kind: PrActKind): Pr {
  return kind === "accept" ? { ...pr, draft: false, column: "working" } : { ...pr, column: "merge" };
}

const same = (a: Pr, b: Pr) => a.repo === b.repo && a.number === b.number;

// Replaces the PR in the cached list; every other card and a missing cache stay as they are.
export function replacePr(list: PrList | undefined, next: Pr): PrList | undefined {
  return list && { ...list, prs: list.prs.map((p) => (same(p, next) ? next : p)) };
}

const LIST = ["apm", "prs"] as const;
const find = (list: PrList | undefined, pr: Pr) => list?.prs.find((p) => same(p, pr));

// The mutation's onMutate / onError for one card. The snapshot is this PR alone, so a rollback does not undo another
// card's change or a refetch that landed meanwhile.
export function optimisticAct(qc: QueryClient, pr: Pr) {
  return {
    onMutate: async ({ kind }: PrAct) => {
      await qc.cancelQueries({ queryKey: LIST });
      const prev = find(qc.getQueryData<PrList>(LIST), pr) ?? pr;
      qc.setQueryData<PrList>(LIST, (d) => replacePr(d, optimisticPr(prev, kind)));
      return { prev };
    },
    rollback: (ctx: { prev: Pr } | undefined) => {
      if (ctx) qc.setQueryData<PrList>(LIST, (d) => replacePr(d, ctx.prev));
    },
  };
}
