// The result of `apm.machine.decide` (shared/machine-rpc.ts), read as one answer. Pure and node-importable, so test/machine.test.ts runs it.
// The RPC answers `ok` even when a repository refused the write, so the client reads the result: an answer that no repository
// took, or that some repository refused, is a refusal. The card then comes back with the message (client/answered.ts).
type MachineDecideResult = { matched: boolean; settled: readonly unknown[]; errors: readonly { repo: string; error: string }[] };

// The refusal text of a result, or null when every matching repository took the answer. `none` is the text for a result
// that matched no card and gave no error.
export function machineRefusal(r: MachineDecideResult, none: string): string | null {
  if (r.errors.length) return r.errors.map((e) => `${e.repo}: ${e.error}`).join("; ");
  return r.matched && r.settled.length ? null : none;
}
