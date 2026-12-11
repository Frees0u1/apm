// The review card's action is shown at once and rolled back on a refusal (client/prAction.ts), against a real
// QueryClient and a stubbed mutation function: no network.
import assert from "node:assert/strict";
import test from "node:test";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import { optimisticAct, optimisticPr, prActKey, type PrAct, type PrList } from "../client/prAction.ts";
import type { Pr } from "../shared/contracts.ts";

const mkPr = (number: number, over: Partial<Pr> = {}): Pr => ({
  repo: "o/r", number, title: "t", url: "", author: "a", column: "review", draft: false, changes: false, verdict: "pass", checks: "pass",
  state: "PendingReview", blocked: false, headSha: "abc", updatedAt: "", mine: false, selfApprove: null, issues: [], blocker: null,
  progress: null, agents: [], manual: false, ...over,
}) as Pr;
const list = (...prs: Pr[]): PrList => ({ prs, errors: [], overseers: [] });
const col = (qc: QueryClient, n: number) => qc.getQueryData<PrList>(["apm", "prs"])!.prs.find((p) => p.number === n)!.column;

function setup(pr: Pr, run: (a: PrAct) => Promise<void>) {
  const qc = new QueryClient();
  qc.setQueryData(["apm", "prs"], list(pr, mkPr(2)));
  const o = optimisticAct(qc, pr);
  const obs = new MutationObserver<void, Error, PrAct, { prev: Pr; optimistic: Pr }>(qc, {
    mutationKey: prActKey(pr.repo, pr.number), mutationFn: run, onMutate: o.onMutate, onError: (_e, _v, ctx) => o.rollback(ctx),
  });
  return { qc, obs };
}

test("optimisticPr: approve and own go to Pending merge, accept readies the draft in Working", () => {
  const d = mkPr(1, { draft: true });
  assert.equal(optimisticPr(d, "approve").column, "merge");
  assert.equal(optimisticPr(d, "own").column, "merge");
  const a = optimisticPr(d, "accept");
  assert.deepEqual([a.draft, a.column], [false, "working"]);
});

test("the cache is patched before the mutation function resolves, other cards untouched", async () => {
  let release!: () => void;
  const { qc, obs } = setup(mkPr(1), () => new Promise<void>((r) => { release = r; }));
  const p = obs.mutate({ kind: "approve", headSha: "abc" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(col(qc, 1), "merge");
  assert.equal(col(qc, 2), "review");
  release();
  await p;
});

test("a refusal puts the previous PR back and its error stays readable in the mutation cache", async () => {
  const pr = mkPr(1, { draft: true });
  const { qc, obs } = setup(pr, async () => { throw new Error("refused"); });
  await assert.rejects(obs.mutate({ kind: "accept", headSha: "abc" }), /refused/);
  assert.deepEqual(qc.getQueryData<PrList>(["apm", "prs"])!.prs[0], pr);
  const [m] = qc.getMutationCache().findAll({ mutationKey: prActKey(pr.repo, pr.number) });
  assert.equal(m.state.status, "error");
  assert.equal((m.state.error as Error).message, "refused");
});

test("when the refetch disagrees with the patch, the server state wins", async () => {
  const pr = mkPr(1);
  const { qc, obs } = setup(pr, async () => {});
  await qc.prefetchQuery({ queryKey: ["apm", "prs"], queryFn: async () => list(pr, mkPr(2)), staleTime: 0 });
  await obs.mutate({ kind: "approve", headSha: "abc" });
  assert.equal(col(qc, 1), "merge");
  // The approval did not land: GitHub still has the PR in review.
  await qc.fetchQuery({ queryKey: ["apm", "prs"], queryFn: async () => list(pr, mkPr(2)), staleTime: 0 });
  assert.equal(col(qc, 1), "review");
});

test("a card that unmounts while the action is pending still gets the rollback and keeps the error", async () => {
  const pr = mkPr(1);
  let fail!: (e: Error) => void;
  const { qc, obs } = setup(pr, () => new Promise<void>((_, rej) => { fail = rej; }));
  void obs.mutate({ kind: "approve", headSha: "abc" }).catch(() => {});
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(col(qc, 1), "merge");
  obs.reset(); // what the card's unmount does
  fail(new Error("refused"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(col(qc, 1), "review");
  const ms = qc.getMutationCache().findAll({ mutationKey: prActKey(pr.repo, pr.number) });
  assert.equal(ms.at(-1)!.state.status, "error");
});

test("a refusal does not overwrite a fresher entry a refetch brought meanwhile", async () => {
  const pr = mkPr(1);
  let fail!: (e: Error) => void;
  const { qc, obs } = setup(pr, () => new Promise<void>((_, rej) => { fail = rej; }));
  void obs.mutate({ kind: "approve", headSha: "abc" }).catch(() => {});
  await new Promise((r) => setTimeout(r, 0));
  const fresher = mkPr(1, { headSha: "def", column: "revise" });
  qc.setQueryData(["apm", "prs"], list(fresher, mkPr(2)));
  fail(new Error("refused"));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(qc.getQueryData<PrList>(["apm", "prs"])!.prs[0], fresher);
});
