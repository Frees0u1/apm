// Where the repository config lives (spec config.md, section P6). Each reader tries the new path first and the old path
// second, at one commit or in one working tree, and never merges the two files. The v1 personal file .github/apm.yml
// is not a candidate: only apm-flow migrate and the board read it.
export const REPO_CONFIG_PATH = ".github/apm/config.yml";
export const LEGACY_REPO_CONFIG_PATH = ".github/apm.example.yml";
export const REPO_CONFIG_PATHS = [REPO_CONFIG_PATH, LEGACY_REPO_CONFIG_PATH];

// The exact texts of section P7. Every surface gives the same text.
export const W1 = `${LEGACY_REPO_CONFIG_PATH}: old location of the repository config. Rename it to ${REPO_CONFIG_PATH} with apm-flow migrate, then merge the change by PR. The old location loads until the next formal release.`;
export const W2 = `${LEGACY_REPO_CONFIG_PATH}: ignored, because ${REPO_CONFIG_PATH} exists. Remove the old file by PR.`;

// For a reader that fetches text (git show, the GitHub contents API): read(rel) returns the text of a path, or null when
// the path does not exist. It throws for any other failure, so an unreadable new file never falls back to the old one.
// Returns { path, legacy, text }, or null when neither path exists.
export function readRepoConfigText(read) {
  for (const rel of REPO_CONFIG_PATHS) {
    const text = read(rel);
    if (text !== null) return { path: rel, legacy: rel === LEGACY_REPO_CONFIG_PATH, text };
  }
  return null;
}

// has(rel) tells whether a path exists. Returns { path, legacy, warnings }; path is null when neither file exists.
export function pickRepoConfig(has) {
  if (has(REPO_CONFIG_PATH)) return { path: REPO_CONFIG_PATH, legacy: false, warnings: has(LEGACY_REPO_CONFIG_PATH) ? [W2] : [] };
  if (has(LEGACY_REPO_CONFIG_PATH)) return { path: LEGACY_REPO_CONFIG_PATH, legacy: true, warnings: [W1] };
  return { path: null, legacy: false, warnings: [] };
}
