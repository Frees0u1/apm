import { ignore } from "../../../shared/ignore.mjs";
import { readMigrationConfigText } from "../../../shared/repo-config.mjs";

// The open PRs whose branch still has the old example file: after the deployment each such worktree fails the config check.
// `isStale(text)` tells from the example file's text whether it is old. A branch without a readable example file has
// nothing to merge.
export function staleBranches(gh, isStale) {
  const out = [];
  for (const p of gh?.openPrs?.() ?? []) {
    if (p.isCrossRepository) continue;
    try {
      // The new path first, then the old path (section P6): a missing path falls through, any other error stops.
      const found = readMigrationConfigText((rel) => {
        try {
          const file = gh.json("api", `repos/{owner}/{repo}/contents/${rel}?ref=${encodeURIComponent(p.headRefName)}`);
          return Buffer.from(file?.content ?? "", "base64").toString("utf8");
        } catch (e) {
          if (/\b404\b|Not Found/i.test(String(e?.stderr ?? e?.message ?? e))) return null;
          throw e;
        }
      });
      // `found` (the path that was read, and whether it is the old one) is the second argument, for a caller that needs it.
      if (found && isStale(found.text, found)) out.push(`#${p.number} (${p.headRefName})`);
    } catch (e) {
      ignore("a branch without a readable example file has nothing to merge", e);
    }
  }
  return out;
}
