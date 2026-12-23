// GitHub issue reads, writes, marker lookup, and GraphQL status sync for New request (used by server/intake-context.ts).
import { findSimilar, markerOf, type Workflow } from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import { labelNames } from "../shared/queue-order.mjs";

export type FiledIssue = { number: number; html_url: string; title: string; state?: string; labels?: { name: string }[]; type?: { name: string } | null };
export type GhIssue = { number: number; state: string; title: string; body: string | null; html_url: string; labels: { name: string }[]; type?: { name: string } | null };
export type SyncedIssue = { title: string | null; issueType: string | null; githubState: "open" | "closed"; state: string | null };

export type IntakeGitHubDeps = {
  gh(args: string[], input?: string): Promise<string>;
  login(): Promise<string>;
  workflow(repo: string): Promise<Workflow>;
  log?(message: string): void;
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
  const patch = async (repo: string, n: number, body: Record<string, unknown>): Promise<FiledIssue | null> => {
    const out = await deps.gh(["api", "-X", "PATCH", `repos/${repo}/issues/${n}`, "--input", "-"], JSON.stringify(body));
    if (!out.trim()) return null;
    try {
      return JSON.parse(out) as FiledIssue;
    } catch (e) {
      ignore("output that is not the issue JSON counts as no issue", e);
      return null;
    }
  };

  // Close as not planned and remove the state label (closed issues carry none, states.md section 1).
  async function closeIssue(repo: string, n: number) {
    const [issue, workflow] = await Promise.all([getIssue(repo, n), deps.workflow(repo)]);
    const labels = labelNames(issue).filter((l) => !workflow.stateLabels.includes(l));
    await patch(repo, n, { state: "closed", state_reason: "not_planned", labels });
  }

  // Takes the observed native type from a GitHub response; if absent and the repository requires a native type
  // (issueTypes is non-empty), reads the issue back via getIssue(). Never falls back to the requested type.
  async function observeType(
    repo: string,
    number: number,
    response: Pick<FiledIssue, "type"> | null | undefined,
    issueTypes: readonly string[],
  ): Promise<string | null> {
    const direct = response?.type?.name ?? null;
    if (direct || !issueTypes.length) return direct;
    try {
      const freshIssue = await getIssue(repo, number);
      return freshIssue.type?.name ?? null;
    } catch (e) {
      deps.log?.(`[apm requests] read-back ${repo}#${number}: ${(e as Error).message}`);
      return null;
    }
  }

  // Batch-read submitted issues' title, native type, GitHub open/closed state, and APM state label via GraphQL.
  async function fetchSubmitted(repo: string, numbers: number[]): Promise<Map<number, SyncedIssue>> {
    const outMap = new Map<number, SyncedIssue>();
    const [owner, name] = repo.split("/");
    if (!owner || !name || !numbers.length) return outMap;
    const workflow = await deps.workflow(repo);
    type GqlIssue = { number: number; title?: string; state?: string; issueType?: { name: string } | null; labels?: { nodes: { name: string }[] } } | null;
    const chunks: number[][] = [];
    for (let i = 0; i < numbers.length; i += 50) chunks.push(numbers.slice(i, i + 50));
    for (const first of chunks) {
      for (let ns = first; ns.length;) {
        const fields = ns.map((n) => `i${n}: issue(number: ${n}) { number title state issueType { name } labels(first: 50) { nodes { name } } }`).join(" ");
        const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`;
        try {
          const out = JSON.parse(await deps.gh(["api", "graphql", "-f", `query=${query}`, "-f", `owner=${owner}`, "-f", `name=${name}`])) as {
            data?: { repository?: Record<string, GqlIssue> };
          };
          const found = out.data?.repository ?? {};
          for (const x of Object.values(found)) {
            if (!x || typeof x.number !== "number") continue;
            const labels = x.labels?.nodes ?? [];
            const apmState = workflow.stateLabels.find((s) => labels.some((l) => l.name === s)) ?? null;
            const ghState: "open" | "closed" = x.state?.toUpperCase() === "CLOSED" ? "closed" : "open";
            outMap.set(x.number, {
              title: x.title || null,
              issueType: x.issueType?.name ?? null,
              githubState: ghState,
              state: apmState,
            });
          }
          break;
        } catch (e) {
          const gone = new Set([...String((e as Error).message).matchAll(/with the number of (\d+)/g)].map((m) => Number(m[1])));
          if (!gone.size || !ns.some((n) => gone.has(n))) {
            deps.log?.(`[apm requests] sync ${repo}: ${(e as Error).message}`);
            break;
          }
          ns = ns.filter((n) => !gone.has(n));
        }
      }
    }
    return outMap;
  }

  return { findFiled, similar, getIssue, patch, closeIssue, observeType, fetchSubmitted };
}
