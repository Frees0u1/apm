export const REPO_CONFIG_PATH: ".github/apm/config.yml";
export const LEGACY_REPO_CONFIG_PATH: ".github/apm.example.yml";
export const REPO_CONFIG_PATHS: readonly string[];
export const E1: string;
export function oldLocation(path: string): string;
export const readMigrationConfigText: typeof readRepoConfigText;
export const pickMigrationConfig: typeof pickRepoConfig;
export const W2: string;
export interface RepoConfigPick {
  path: string | null;
  legacy: boolean;
  warnings: string[];
}
export function pickRepoConfig(has: (rel: string) => boolean): RepoConfigPick;
export function readRepoConfigText(read: (rel: string) => string | null): { path: string; legacy: boolean; text: string } | null;
