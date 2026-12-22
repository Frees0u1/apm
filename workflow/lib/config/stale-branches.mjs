import { ignore } from "../../../shared/ignore.mjs";

// The open PRs whose branch still has the old example file: after the deployment each such worktree fails the config check.
// `isStale(text)` tells from the example file's text whether it is old. A branch without a readable example file has
// nothing to merge.
export function staleBranches(gh, isStale) {
  const out = [];
  for (const p of gh?.openPrs?.() ?? []) {
    if (p.isCrossRepository) continue;
    try {
      const file = gh.json("api", `repos/{owner}/{repo}/contents/.github/apm.example.yml?ref=${encodeURIComponent(p.headRefName)}`);
      if (isStale(Buffer.from(file?.content ?? "", "base64").toString("utf8"))) out.push(`#${p.number} (${p.headRefName})`);
    } catch (e) {
      ignore("a branch without a readable example file has nothing to merge", e);
    }
  }
  return out;
}
