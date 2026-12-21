// GitHub issue reads, writes, marker lookup, and GraphQL status sync for New request (server/intake.ts).
import { findSimilar, markerOf, type Workflow } from "../shared/contracts.ts";

export type FiledIssue = { number: number; html_url: string; title: string; state?: string; labels?: { name: string }[]; type?: { name: string } | null };
export type GhIssue = { number: number; state: string; title: string; body: string | null; html_url: string; labels: { name: string }[]; type?: { name: string } | null };
export type SyncedIssue = { title: string | null; issueType: string | null; githubState: "open" | "closed"; state: string | null };

export type IntakeGitHubDeps = {
  gh(args: string[], input?: string): Promise<string>;
  login(): Promise<string>;
  workflow(repo: string): Promise<Workflow>;
};

export function createIntakeGitHub(deps: IntakeGitHubDeps) {
  // The marker lookup: the maintainer's issues since startedAt, closed ones included, from the REST list (not search).
  async function findFiled(meta: { id: string; repo: string; startedAt: string }): Promise<FiledIssue | null> {
    const login = await deps.login();
    // `since` compares GitHub's clock with this host's: a margin keeps a fast local clock from hiding the issue.
    const since = new Date(Date.parse(meta.startedAt) - 15 * 60_000).toISOString();
    const out = await deps.gh(["api", `repos/${meta.repo}/issues?creator=${encodeURIComponent(login)}&since=${encodeURIComponent(since)}&state=all&per_page=100`]);
    const issues = JSON.parse(out) as (FiledIssue & { body: string | null; pull_request?: unknown })[];
    return issues.find((i) => !i.pull_request && markerOf(i.body) === meta.id) ?? null;
  }

  // Shown only to the maintainer in the Requests list; never put in a prompt or in the issue.
  const similar = (repo: string, title: string, self: number) =>
    findSimilar(title, self, async (words) => JSON.parse(await deps.gh(["api", "-X", "GET", "search/issues", "-f", `q=repo:${repo} is:issue is:open in:title ${words.join(" OR ")}`, "-f", "per_page=4", "--jq", "[.items[].number]"])) as number[]);

  const getIssue = async (repo: string, n: number): Promise<GhIssue> => JSON.parse(await deps.gh(["api", `repos/${repo}/issues/${n}`]));
  const patch = (repo: string, n: number, body: Record<string, unknown>) => deps.gh(["api", "-X", "PATCH", `repos/${repo}/issues/${n}`, "--input", "-"], JSON.stringify(body));

  // Close as not planned and remove the state label (closed issues carry none, states.md section 1).
  async function closeIssue(repo: string, n: number) {
    const [issue, workflow] = await Promise.all([getIssue(repo, n), deps.workflow(repo)]);
    const labels = issue.labels.map((l) => l.name).filter((l) => !workflow.stateLabels.includes(l));
    await patch(repo, n, { state: "closed", state_reason: "not_planned", labels });
  }

  return { findFiled, similar, getIssue, patch, closeIssue };
}
