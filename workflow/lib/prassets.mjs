// `apm-flow pr-assets push <pr> <file...>`: puts screenshots on the repository's `pr-assets` branch under `pr-<pr>/` and
// prints the URLs that render inline in a PR description (workflow/spec/design-review.md section 2). It works in its own
// temporary clone, so the agent's worktree is never touched and the agent writes no shell script (no mktemp, `$()` or
// rm -rf for the permission broker to stop on). pr-assets shares no history with the default branch and is never
// force-pushed: a rejected push (another agent pushed first) fetches again and retries.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertPublicText } from "../../server/github-privacy.mjs";

const git = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8" });

// "owner/name" of an origin URL (https or ssh), or null.
export const slugOfUrl = (url) => /[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1] ?? null;

export function pushPrAssets({ cwd, pr, files, agent = "apm", attempts = 3, log = () => {} }) {
  if (!Number.isInteger(pr) || pr < 1) throw new Error("pr-assets push <pr> <file...>: <pr> is a PR number");
  if (!files.length) throw new Error("pr-assets push <pr> <file...>: name at least one file");
  const sources = files.map((f) => path.resolve(cwd, f));
  for (const f of sources) {
    if (!fs.statSync(f, { throwIfNoEntry: false })?.isFile()) throw new Error("pr-assets: an input is not a file");
    // Scan readable metadata as a last guard. This cannot inspect rendered pixels.
    assertPublicText(fs.readFileSync(f).toString("latin1"));
    assertPublicText(path.basename(f));
  }
  const origin = git(cwd, ["remote", "get-url", "origin"]);
  if (origin.status !== 0) throw new Error("this checkout has no `origin` remote");
  const url = origin.stdout.trim();
  const slug = slugOfUrl(url);
  if (!slug) throw new Error(`cannot read owner/name from origin ${url}`);
  const names = sources.map((f) => path.basename(f));
  if (new Set(names).size !== names.length) throw new Error("two files share a name; rename one so neither overwrites the other");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "apm-pr-assets-"));
  try {
    let last = "";
    for (let i = 1; i <= attempts; i++) {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir);
      git(dir, ["init", "-q"]);
      // The first push creates the branch: a failed fetch is carried on from an empty history.
      const fetched = git(dir, ["fetch", "-q", url, "pr-assets"]);
      if (fetched.status === 0) git(dir, ["checkout", "-q", "FETCH_HEAD"]);
      else if (/couldn't find remote ref/i.test(fetched.stderr)) git(dir, ["checkout", "-q", "--orphan", "pr-assets"]);
      else {
        last = fetched.stderr.trim().split("\n").at(-1);
        log(`fetch attempt ${i} of ${attempts} failed: ${last}`);
        continue;
      }
      fs.mkdirSync(path.join(dir, `pr-${pr}`), { recursive: true });
      sources.forEach((f, k) => fs.copyFileSync(f, path.join(dir, `pr-${pr}`, names[k])));
      git(dir, ["add", "-A"]);
      const committed = git(dir, ["-c", "user.name=apm-flow", "-c", "user.email=apm-flow@users.noreply.github.com", "commit", "-qm", `[${agent}] Screenshots for PR #${pr}`]);
      if (committed.status !== 0 && !/nothing to commit/.test(committed.stdout + committed.stderr)) throw new Error(`commit failed: ${(committed.stderr || committed.stdout).trim()}`);
      const pushed = git(dir, ["push", "-q", url, "HEAD:refs/heads/pr-assets"]);
      if (pushed.status === 0) return names.map((n) => `https://github.com/${slug}/blob/pr-assets/pr-${pr}/${n}?raw=true`);
      last = (pushed.stderr || pushed.stdout).trim().split("\n").at(-1);
      log(`push attempt ${i} of ${attempts} failed: ${last}`);
      if (!/rejected|non-fast-forward|fetch first/i.test(pushed.stderr)) break;
    }
    throw new Error(`could not push to pr-assets: ${last}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
