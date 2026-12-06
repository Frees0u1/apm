// Read-only deployment ledger reader for the Paseo board, mirroring server/overseer.ts:
// reads ${XDG_STATE_HOME:-~/.local/state}/apm/<owner>-<name>/deployments.jsonl directly,
// with no writes, no locks, no apm-flow subprocess, and no GitHub calls.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEPLOYMENTS_FILE, type Deployment, parseDeployments } from "../shared/deployments.mjs";
import { stateDirName, stateRoot } from "./overseer.ts";

export { DEPLOYMENTS_FILE, parseDeployments, type Deployment };

const readOr = (file: string) => readFile(file, "utf8").then((t) => t, () => null);
const listDir = (dir: string) => readdir(dir).then((x) => x, () => [] as string[]);

export type DeploymentsResult = {
  deployments: Deployment[];
  warnings: string[];
};

export async function readDeploymentsFromFile(
  file: string,
  options?: { repo?: string | null; limit?: number | null },
): Promise<DeploymentsResult> {
  const text = await readOr(file);
  if (text === null) return { deployments: [], warnings: [] };
  return parseDeployments(text, options);
}

export async function readDeployments(
  repo: string,
  options?: { limit?: number | null; env?: NodeJS.ProcessEnv },
): Promise<DeploymentsResult> {
  const root = stateRoot(options?.env);
  const names = await listDir(root);
  const name = stateDirName(repo, names);
  if (!name) return { deployments: [], warnings: [] };
  return readDeploymentsFromFile(join(root, name, DEPLOYMENTS_FILE), {
    repo,
    limit: options?.limit ?? null,
  });
}
