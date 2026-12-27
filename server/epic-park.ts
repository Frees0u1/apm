// The board's epic write: it runs `apm-flow epic park|release <n> --json` in the repository's checkout. The command checks
// the maintainer and the gh login itself and takes no `--by`, so a refusal comes back as the CLI's own `epic <sub>: ...`
// line and reaches the card unchanged.
import type { z } from "zod";
import type { epicPark } from "../shared/epic-park.ts";

export type EpicParkDeps = {
  // Throws unless the repository is selected in board settings.
  checkRepo(repo: string): Promise<unknown>;
  // The repository's checkout on this host, or null.
  checkoutOf(repo: string): Promise<string | null>;
  // stdout of the bundled apm-flow run in the checkout; rejects with the last line of stderr.
  cli(checkout: string, args: string[]): Promise<string>;
  nudge(repo: string, opts: { refreshGithub: boolean }): void;
};

export async function setEpicParked(deps: EpicParkDeps, repo: string, number: number, parked: boolean): Promise<z.infer<typeof epicPark.output>> {
  await deps.checkRepo(repo);
  const checkout = await deps.checkoutOf(repo);
  if (!checkout) throw new Error(`No checkout of ${repo} on this host.`);
  const done = JSON.parse(await deps.cli(checkout, ["epic", parked ? "park" : "release", String(number), "--json"])) as { issue: number; parked: boolean; changed: boolean };
  deps.nudge(repo, { refreshGithub: true });
  return { issue: done.issue, parked: done.parked, changed: done.changed };
}
