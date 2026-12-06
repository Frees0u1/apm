// Types for shared/deployments.mjs, so the board's TypeScript can import it.
export const DEPLOYMENTS_FILE: "deployments.jsonl";
export type DeploymentStatus = "running" | "succeeded" | "failed" | "needs-user";
export type DeploymentEndStatus = "succeeded" | "failed" | "needs-user";
export const DEPLOY_STATUSES: readonly DeploymentStatus[];
export const END_STATUSES: readonly DeploymentEndStatus[];

export type Deployment = {
  id: string;
  repo: string;
  sha: string;
  ref: string | null;
  status: DeploymentStatus;
  startedAt: string;
  endedAt: string | null;
  actor: string | null;
  agentId: string | null;
  run: string | null;
  summary: string | null;
  links: string[];
  failure: string | null;
};

export function parseDeploymentLine(
  line: string,
  lineNumber?: number,
): { record: Deployment; warning: null } | { record: null; warning: string };

export function parseDeployments(
  text: string | null | undefined,
  options?: { repo?: string | null; limit?: number | null },
): { deployments: Deployment[]; warnings: string[] };
