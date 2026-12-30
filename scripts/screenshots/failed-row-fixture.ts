// A failed request row of the scenario "failed": an agent failure or a GitHub failure (Clear removes one).
import { requestRowSchema } from "../../shared/request.ts";

const minute = 60_000;

export const failedRow = (repo: string, id: string, text: string, error: string, retry: "agent" | "github") => {
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
  return requestRowSchema.parse({
    id, repo, text, startedAt: ago(20 * minute), agentId: `agent-${id}`, status: "failed", archived: false, number: null, url: null, title: null, state: null,
    draft: null, issueType: null, githubState: null, similar: [], error, retry, updatedAt: ago(19 * minute),
  });
};
