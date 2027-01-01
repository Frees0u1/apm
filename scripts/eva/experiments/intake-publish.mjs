// Eva live intake publisher: creates one real GitHub issue per proposal through the gh CLI (workflow/spec/report.md, "Intake command").
// An experiment module. The command loads it only after the gate, the `--live` flag and the supervisor mode said yes. It runs gh
// only through `run`, so a test gives a fake runner and makes no network call. It checks no grant itself: the command checks the
// three conditions before each write, inside `create` too.
import { execFile } from "node:child_process";

export const KEY_MARKER_PREFIX = "eva:key=";
export const ORIGIN_MARKER = "<!-- eva:origin=eva -->";
export const DEFAULT_TIMEOUT_MS = 60_000;
// The most pages that findByKey reads: 10 pages of 100 issues. A lookup that reaches the limit with no answer throws.
export const MAX_PAGES = 10;
const PER_PAGE = 100;

// The hidden marker that holds the stable key. A key cannot hold "-->" or a line break, so the marker cannot end early.
export function keyMarker(key) {
  if (typeof key !== "string" || key === "" || /-->|[\r\n]/.test(key)) throw new Error("the proposal key cannot go into a marker");
  return `<!-- ${KEY_MARKER_PREFIX}${key} -->`;
}

// The body of a live issue: the body of issueDraft and the two hidden markers.
export function liveBody(draft) {
  return `${draft.body}\n\n${keyMarker(draft.key)}\n${ORIGIN_MARKER}\n`;
}

// The default gh runner: gh with the arguments and an optional stdin. It rejects on a timeout, on the abort signal and on a non-zero exit.
export function ghRunner({ timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return (args, { input, signal } = {}) =>
    new Promise((resolve, reject) => {
      const child = execFile("gh", args, { timeout: timeoutMs, signal, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
      if (input !== undefined) child.stdin.end(input);
      else child.stdin.end();
    });
}

// `run(args, { input, signal })` gives the stdout of gh. `labels` is { priority, triage }, the names from the repository config.
export function createLivePublisher({ slug, run, labels, since: defaultSince, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof slug !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(slug)) throw new Error("a repository slug is required");
  if (typeof labels?.priority !== "string" || typeof labels?.triage !== "string") throw new Error("the priority and Triage label names are required");
  const gh = run ?? ghRunner({ timeoutMs });
  return {
    // The issue that holds the key marker, in open and closed issues. It reads the REST list, not search: search has an index delay.
    async findByKey(key, { signal, since = defaultSince } = {}) {
      const marker = keyMarker(key);
      for (let page = 1; page <= MAX_PAGES; page++) {
        const query = `state=all&sort=created&direction=desc&per_page=${PER_PAGE}&page=${page}${since ? `&since=${encodeURIComponent(since)}` : ""}`;
        const out = await gh(["api", `repos/${slug}/issues?${query}`], { signal });
        let list;
        try {
          list = JSON.parse(out);
        } catch {
          throw new Error("gh gave an unreadable issue list");
        }
        if (!Array.isArray(list)) throw new Error("gh gave an unreadable issue list");
        // A pull request is also in this list. Only an issue can hold the marker of the key.
        const hit = list.find((x) => x && !x.pull_request && typeof x.body === "string" && x.body.includes(marker));
        if (hit) {
          if (!Number.isSafeInteger(hit.number)) throw new Error("gh gave an issue with no number");
          return { issue: hit.number };
        }
        if (list.length < PER_PAGE) return null;
      }
      throw new Error(`the key was not found in ${MAX_PAGES} pages of issues: the lookup is uncertain`);
    },
    async create(draft, { signal } = {}) {
      const out = await gh(["issue", "create", "--repo", slug, "--title", draft.title, "--body-file", "-", "--label", labels.priority, "--label", labels.triage], { input: liveBody(draft), signal });
      const m = /\/issues\/(\d+)\s*$/.exec(String(out).trim());
      if (!m) throw new Error("gh gave no issue URL");
      return { issue: Number(m[1]) };
    },
  };
}
