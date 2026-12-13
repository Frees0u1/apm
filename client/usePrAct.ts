import { type QueryClient, useMutationState } from "@tanstack/react-query";
import { STALE_DESIGN, STALE_HEAD, type Pr } from "../shared/contracts";
import { prActKey, type PrAct } from "./applied";
import { msg } from "./kit";

// A new confirmation starts clean: drop the earlier failed action of this PR from the mutation cache.
export const clearActErrors = (qc: QueryClient, key: readonly unknown[]) => {
  const cache = qc.getMutationCache();
  for (const m of cache.findAll({ mutationKey: key })) if (m.state.status === "error") cache.remove(m);
};

export const isStale = (e: unknown) => msg(e).includes(STALE_HEAD) || msg(e).includes(STALE_DESIGN);

// The newest Approve / Accept / comment on a PR, read from the mutation cache (the sheet closes on the click and the card
// moves columns, so no component holds it), and its refusal when the card is back in To review and it still applies. A card
// no longer in To review cannot retry: the refetch already moved it, so the error is not offered there.
export function usePrAct(pr: Pr) {
  const last = useMutationState({
    filters: { mutationKey: prActKey(pr.repo, pr.number) },
    select: (m) => ({ status: m.state.status, error: m.state.error, variables: m.state.variables as PrAct | undefined }),
  }).at(-1);
  const failed = pr.column === "review" && last?.status === "error" && last.error && last.variables && (isStale(last.error) || last.variables.headSha === pr.headSha) ? { error: last.error, variables: last.variables } : null;
  return { last, failed };
}
