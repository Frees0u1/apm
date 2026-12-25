// Types for paseo-workspace.mjs, so the board's TypeScript can import it.
import type { PaseoApi } from "@getpaseo/client";

export type AgentProject = { name: string; root: string };
export type DraftRequestSpec = { project: AgentProject; path: string; title: string };
export type PaseoProjectClient = {
  addProject?(path: string): Promise<{ project?: { projectId?: string } | null; error?: string | null }>;
  renameProject?(projectId: string, name: string): Promise<unknown>;
};

export declare const DRAFT_REQUEST_TITLE: string;
export declare function agentProjectName(repo: string): string;
export declare function draftRequestSpec(baseDir: string, repo: string): DraftRequestSpec;
export declare function listAllWorkspaces(api: PaseoApi): Promise<{ id: string; directory: string | null; projectId: string | null }[]>;
export declare function ensureAgentProject(
  conn: { api: PaseoApi; client?: PaseoProjectClient | null },
  project: AgentProject,
): Promise<string>;
export declare function ensureDraftWorkspace(
  conn: { api: PaseoApi; client?: PaseoProjectClient | null; log?: (message: string) => void },
  spec: DraftRequestSpec,
  repo?: string,
): Promise<{ workspaceId: string; cwd: string }>;
