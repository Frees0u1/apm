import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertPublicText, privateContent } from "../../server/github-privacy.mjs";
import { checkGhWrite } from "../../server/gh-write-privacy.mjs";
import { labelNames } from "../../shared/queue-order.mjs";

// Every GitHub call goes through the gh CLI from PATH, run inside the repository so {owner}/{repo} resolve.
// Identity is whatever gh is signed in as (or GH_TOKEN, e.g. from the app-identity wrappers). `env` replaces the
// environment gh runs with (the engine's publisher passes the App's GH_TOKEN, engine/publisher.mjs).
// `gh api` flags that take a value; the value is not the endpoint.
const API_VALUE_FLAGS = new Set(["-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "--input", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "--preview", "-p"]);

// The kind of one gh call, for the meter: the first two words that are not flags (`pr view`, `issue edit`).
// `api graphql` stays; `api` with a REST path is `api rest`, since the path holds issue and PR numbers.
// Nothing else of argv goes into the key.
function ghCallKey(args) {
  const words = [];
  for (let i = 0; i < args.length && words.length < 2; i++) {
    const a = String(args[i]);
    if (a.startsWith("-")) {
      if (words[0] === "api" && API_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    words.push(a);
  }
  if (words[0] === "api" && words.length > 1) return words[1] === "graphql" ? "api graphql" : "api rest";
  return words.join(" ") || "gh";
}

// One meter per tick (engine/tick.mjs): the count and wall time of every gh call made inside withGhMeter, in total,
// by tick step and by kind. A call outside a meter records nothing.
const meterStore = new AsyncLocalStorage();

export function withGhMeter(fn) {
  const meter = { calls: 0, ms: 0, steps: {}, kinds: {}, step: "other" };
  const bump = (bucket, key, ms) => {
    const e = (bucket[key] ??= { calls: 0, ms: 0 });
    e.calls += 1;
    e.ms += ms;
  };
  meter.add = (kind, ms) => {
    meter.calls += 1;
    meter.ms += ms;
    bump(meter.steps, meter.step, ms);
    bump(meter.kinds, kind, ms);
  };
  meter.record = () => ({ calls: meter.calls, ms: meter.ms, steps: meter.steps, kinds: meter.kinds });
  return meterStore.run(meter, () => fn(meter));
}

// Names the tick step the next gh calls count under. No meter: nothing happens.
export function setGhStep(name) {
  const meter = meterStore.getStore();
  if (meter) meter.step = name;
}

function metered(args, run) {
  const meter = meterStore.getStore();
  if (!meter) return run();
  const t0 = Date.now();
  try { return run(); } finally { meter.add(ghCallKey(args), Date.now() - t0); }
}

export function formatGhError(args, err) {
  const code = err?.status ?? err?.code ?? "unknown";
  const sub = args.slice(0, 2).filter((a) => !a.startsWith("-")).join(" ") || "gh";
  const raw = String(err?.stderr || err?.message || err || "");
  if (privateContent(raw).length) return new Error(`gh ${sub} failed (exit ${code}): diagnostic withheld because it may contain private information`);
  const redacted = raw
    .replace(/gh[pousr]_[A-Za-z0-9_]+/g, "[REDACTED]")
    .replace(/github_pat_[A-Za-z0-9_]+/g, "[REDACTED]")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/token\s+\S+/gi, "token [REDACTED]");
  const lines = redacted.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 3);
  const detail = lines.length ? lines.join(" | ") : "no stderr";
  return new Error(`gh ${sub} failed (exit ${code}): ${detail}`);
}

export function makeGh(root, { env, runner = execFileSync } = {}) {
  // The privacy check reads files from `root`, where gh runs.
  const readFile = (name) => {
    const file = path.resolve(root, name);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("unsupported file");
    return fs.readFileSync(file);
  };
  const gh = (...args) => {
    checkGhWrite(args, { readFile });
    try {
      return metered(args, () => runner("gh", args, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) })).trim();
    } catch (err) {
      throw formatGhError(args, err);
    }
  };
  // Runs gh with `input` as the `--input -` payload. The payload goes to gh as a private temporary file, not on
  // stdin: the agent gh wrapper runs the privacy guard as a separate process that sees argv only, so it can check
  // a file but not a stream. The same file gets the in-process check here.
  const ghInput = (args, input) => {
    const dir = fs.mkdtempSync(path.resolve(os.tmpdir(), "apm-gh-input-"));
    try {
      const file = path.join(dir, "payload.json");
      fs.writeFileSync(file, input, { mode: 0o600 });
      const fileArgs = args.map((a, i) => (a === "-" && args[i - 1] === "--input") ? file : a === "--input=-" ? `--input=${file}` : a);
      checkGhWrite(fileArgs, { readFile });
      try {
        return metered(args, () => runner("gh", fileArgs, { cwd: root, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"], ...(env ? { env } : {}) })).trim();
      } catch (err) {
        throw formatGhError(args, err);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const json = (...args) => JSON.parse(gh(...args) || "null");
  // REST lists across pages; --slurp wraps each page in an outer array.
  const list = (path) => (json("api", path, "--paginate", "--slurp") || []).flat();
  const item = (c, at = c.created_at) => ({ body: c.body || "", at, login: c.user?.login || "", bot: c.user?.type === "Bot", ...(c.html_url ? { url: c.html_url } : {}) });
  const issueItems = (n) => list(`repos/{owner}/{repo}/issues/${n}/comments?per_page=100`).map((c) => item(c));
  const prItems = (n) => [
    ...issueItems(n),
    ...list(`repos/{owner}/{repo}/pulls/${n}/reviews?per_page=100`)
      .filter((r) => r.submitted_at && r.state !== "PENDING")
      .map((r) => ({ ...item(r, r.submitted_at), approved: r.state === "APPROVED", changes: r.state === "CHANGES_REQUESTED", commit: r.commit_id ?? null })),
    ...list(`repos/{owner}/{repo}/pulls/${n}/comments?per_page=100`).map((c) => item(c)),
  ];
  const headAt = (n) => list(`repos/{owner}/{repo}/pulls/${n}/commits?per_page=100`).at(-1)?.commit?.committer?.date ?? null;
  // Leaves exactly `to` (or none) of `states` on issue or PR n; other labels are kept. Adds before removing,
  // so a failure halfway never leaves an open issue without a state.
  const setState = (n, states, to) => {
    const have = labelNames(json("api", `repos/{owner}/{repo}/issues/${n}`));
    if (to && !have.includes(to)) gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${n}/labels`, "-f", `labels[]=${to}`);
    for (const l of have.filter((l) => states.includes(l) && l !== to)) gh("api", "-X", "DELETE", `repos/{owner}/{repo}/issues/${n}/labels/${encodeURIComponent(l)}`);
  };
  const comment = (n, body) => {
    assertPublicText(body);
    return gh("api", "-X", "POST", `repos/{owner}/{repo}/issues/${n}/comments`, "-f", `body=${body}`);
  };
  // Who last added label `name` to issue n: { login, bot } or null. `list` reads every page (events come oldest
  // first), so the latest is found however long the history; cached for this gh, i.e. one run.
  const labelers = new Map();
  const labeler = (n, name) => {
    const key = `${n}:${name}`;
    if (!labelers.has(key)) {
      const e = list(`repos/{owner}/{repo}/issues/${n}/events?per_page=100`).findLast((x) => x.event === "labeled" && x.label?.name === name);
      labelers.set(key, e?.actor ? { login: e.actor.login, bot: e.actor.type === "Bot" } : null);
    }
    return labelers.get(key);
  };
  const openIssues = () => list("repos/{owner}/{repo}/issues?state=open&per_page=100").filter((i) => !i.pull_request);
  const defaultBranch = () => json("api", "repos/{owner}/{repo}")?.default_branch;
  const openPrs = () => json("pr", "list", "--state", "open", "--limit", "200", "--json", "number,title,headRefName,headRefOid,baseRefName,isCrossRepository,isDraft,reviewDecision,author,labels,statusCheckRollup,mergeable,closingIssuesReferences") || [];
  return { gh, ghInput, json, list, issueItems, prItems, headAt, setState, comment, labeler, openIssues, openPrs, defaultBranch };
}
