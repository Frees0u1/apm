// Check both paths in the same tree or commit. Only migration can use the old file.
export const REPO_CONFIG_PATH = ".github/apm/config.yml";
export const LEGACY_REPO_CONFIG_PATH = ".github/apm.example.yml";
export const REPO_CONFIG_PATHS = [REPO_CONFIG_PATH, LEGACY_REPO_CONFIG_PATH];

// The exact texts of section P7. Every surface gives the same text.
export const oldLocation = (path) => `${path}: old config location, no longer read. Run apm-flow migrate.`;
export const E1 = oldLocation(LEGACY_REPO_CONFIG_PATH);
export const W2 = `${LEGACY_REPO_CONFIG_PATH}: ignored, because ${REPO_CONFIG_PATH} exists. Remove the old file by PR.`;

// For a reader that fetches text (git show, the GitHub contents API): read(rel) returns the text of a path, or null when
// the path does not exist. It throws for any other failure, so an unreadable new file never falls back to the old one.
// Returns { path, legacy, text }, or null when neither path exists.
export function readRepoConfigText(read) {
  const found = readMigrationConfigText(read);
  if (found?.legacy) throw new Error(E1);
  return found;
}

export function readMigrationConfigText(read) {
  for (const rel of REPO_CONFIG_PATHS) {
    const text = read(rel);
    if (text !== null) return { path: rel, legacy: rel === LEGACY_REPO_CONFIG_PATH, text };
  }
  return null;
}

// has(rel) tells whether a path exists. Returns { path, legacy, warnings }; path is null when neither file exists.
export function pickRepoConfig(has) {
  const pick = pickMigrationConfig(has);
  if (pick.legacy) throw new Error(E1);
  return pick;
}

export function pickMigrationConfig(has) {
  if (has(REPO_CONFIG_PATH)) return { path: REPO_CONFIG_PATH, legacy: false, warnings: has(LEGACY_REPO_CONFIG_PATH) ? [W2] : [] };
  if (has(LEGACY_REPO_CONFIG_PATH)) return { path: LEGACY_REPO_CONFIG_PATH, legacy: true, warnings: [] };
  return { path: null, legacy: false, warnings: [] };
}
