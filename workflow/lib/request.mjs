// Read-only CLI support for `apm-flow request check` and `apm-flow request verify <n>`.
// Uses shared/intake.mjs for validation and discrepancy comparison; injectable gh and config for fixture tests.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { INTAKE_STATES, REQUEST_ID, appendRequestMarker, markerOf, validateIntakeDraft, verifyIntakeIssue } from "../../shared/intake.mjs";
import { EXAMPLE_PATH, loadConfig, parseConfig } from "./config.mjs";

const DEFAULT_DEPENDS_PATTERN = "Depends on #(\\d+)";
const SLUG_RE = /^[\w.-]+\/[\w.-]+$/;

// owner/repo of the kit: APM_FEEDBACK_REPO (forks, tests), else package.json `repository`.
export function kitRepo(pkg, env = process.env) {
  if (env.APM_FEEDBACK_REPO) {
    if (!SLUG_RE.test(env.APM_FEEDBACK_REPO)) throw new Error(`APM_FEEDBACK_REPO must be owner/repo, got "${env.APM_FEEDBACK_REPO}"`);
    return env.APM_FEEDBACK_REPO;
  }
  const url = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url || "";
  const m = /^(?:github:)?([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url) || /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) throw new Error("The kit's repository is unknown: set `repository` in its package.json, or APM_FEEDBACK_REPO=owner/repo.");
  return m[1];
}

// Versions only: never the repository, paths or user names of the machine it runs on.
export function environment(version) {
  return [`apm-flow ${version}`, `Node ${process.version}`, `${os.type()} ${os.release()} ${os.arch()}`];
}

export function readPackage(root) {
  return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
}

// The body with an Environment section (the lines from environment()) in front of any request marker.
export function withEnvironment(body, lines) {
  const section = `### Environment\n\n${lines.map((l) => `- ${l}`).join("\n")}`;
  return [String(body ?? "").trim(), section].filter(Boolean).join("\n\n");
}

// The kit repository's own shared config, read through gh: its labels and issue types decide the check, not the
// local repository's. Throws before any write when the file cannot be read or parsed.
export function loadUpstreamConfig(gh, repo, root) {
  let text;
  try {
    text = gh(["api", `repos/${repo}/contents/${EXAMPLE_PATH}`, "-H", "Accept: application/vnd.github.raw"]);
  } catch (e) {
    throw new Error(`cannot read ${EXAMPLE_PATH} of ${repo}: ${e.message}`);
  }
  const { config, errors } = parseConfig(String(text));
  if (!config || errors.length) throw new Error(`invalid ${EXAMPLE_PATH} of ${repo}: ${errors.join("; ") || "no config"}`);
  return { ...config, root };
}

// Extract unique dependency issue numbers from an issue body using config.dependsPattern.
export function extractDependencies(body, dependsPattern = DEFAULT_DEPENDS_PATTERN) {
  if (!body || typeof body !== "string") return [];
  let re;
  try {
    re = new RegExp(dependsPattern || DEFAULT_DEPENDS_PATTERN, "gi");
  } catch {
    re = new RegExp(DEFAULT_DEPENDS_PATTERN, "gi");
  }
  const out = new Set();
  for (const m of body.matchAll(re)) {
    const n = Number(m[1]);
    if (Number.isInteger(n) && n > 0) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

const OBSERVE_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number
      url
      title
      state
      body
      issueType { name }
      labels(first: 100) { nodes { name } }
      milestone { title number }
      parent { number }
      projectItems(first: 20) { nodes { project { title number } } }
    }
  }
}`;

// Read an issue back from GitHub via GraphQL. Strictly preserves observed values:
// absent fields become null or [], never filled from requested values.
export function fetchObservedIssue(number, { gh, config, repo }) {
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1) throw new Error(`issue number must be a positive integer (got ${number})`);
  const [owner, name] = String(repo || "").split("/");
  if (!owner || !name) throw new Error("repository slug (owner/name) is required");
  const raw = gh(["api", "graphql", "-f", `query=${OBSERVE_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${n}`]);
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  const issue = parsed?.data?.repository?.issue;
  if (!issue) throw new Error(`issue #${n} not found in ${repo}`);
  const labels = (issue.labels?.nodes ?? []).map((l) => l.name).filter(Boolean);
  const projects = (issue.projectItems?.nodes ?? [])
    .map((p) => p?.project?.title)
    .filter(Boolean);
  const dependencies = extractDependencies(issue.body ?? "", config?.dependsPattern);
  return {
    number: issue.number,
    url: issue.url ?? null,
    title: issue.title ?? null,
    githubState: issue.state?.toUpperCase() === "CLOSED" ? "closed" : "open",
    type: issue.issueType?.name ?? null,
    labels,
    parent: typeof issue.parent?.number === "number" ? issue.parent.number : null,
    milestone: issue.milestone?.title ?? null,
    projects,
    dependencies,
  };
}

export function checkRequest(draft, config) {
  return validateIntakeDraft(draft, config);
}

export function verifyRequest(number, requested, { gh, config, repo }) {
  const observed = fetchObservedIssue(number, { gh, config, repo });
  const result = verifyIntakeIssue(requested, observed, config);
  return {
    number: observed.number,
    url: observed.url,
    ...result,
  };
}

// Find an issue this tool filed earlier: the last line of its body carries the request marker. Reads every
// issue (open and closed, pull requests excluded). Scoped to the creator when the login is known, else to
// `since` when given.
export function findFiledByMarker(requestId, { gh, repo, since }) {
  let login = "";
  try {
    login = String(gh(["api", "user", "--jq", ".login"]) || "").trim();
  } catch {
    login = "";
  }
  const scope = login ? `&creator=${encodeURIComponent(login)}` : since ? `&since=${encodeURIComponent(since)}` : "";
  const raw = gh(["api", `repos/${repo}/issues?state=all&per_page=100${scope}`, "--paginate", "--slurp"]);
  const pages = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
  const issues = (pages || []).flat().filter((i) => !i.pull_request);
  const hit = issues.find((i) => markerOf(i.body) === requestId);
  return hit ? { number: hit.number, url: hit.html_url ?? null } : null;
}

// The commands that repair one difference between the requested and the observed issue.
// A value safe to paste into a shell: plain words stay as they are, anything else is single-quoted.
const shq = (v) => (/^[A-Za-z0-9_.:/=@%-]+$/.test(String(v)) ? String(v) : `'${String(v).replace(/'/g, "'\\''")}'`);

// A state or priority label is a single-value group: remove the observed label first (one command per line),
// then add the wanted one, so the issue never holds two labels of the group.
function swapLabel(repo, number, observed, wanted) {
  const labels = `repos/${repo}/issues/${number}/labels`;
  const del = (name) => `gh api -X DELETE ${shq(`${labels}/${encodeURIComponent(name)}`)}`;
  const drop = (Array.isArray(observed) ? observed : observed ? [observed] : []).filter((o) => o.toLowerCase() !== wanted.toLowerCase());
  return [...drop.map(del), `gh api -X POST ${labels} -f ${shq(`labels[]=${wanted}`)}`];
}

// The commands that repair one difference between the requested and the observed issue.
export function recoveryActionsFor(differences, { repo, number, requested }) {
  const actions = [];
  for (const d of differences) {
    if (d.field === "type") actions.push(`gh api -X PATCH repos/${repo}/issues/${number} -f ${shq(`type=${requested.type}`)}`);
    else if (d.field === "state") actions.push(...swapLabel(repo, number, d.observed, requested.state));
    else if (d.field === "priority" && d.requested) actions.push(...swapLabel(repo, number, d.observed, d.requested));
    else actions.push(`check ${d.field} of issue #${number} by hand`);
  }
  return actions;
}

// The HTTP status in a gh error message, or null when it has none (a timeout, a dropped connection).
const httpStatusOf = (message) => {
  const m = /\bHTTP (\d{3})\b/.exec(message);
  return m ? Number(m[1]) : null;
};
// GitHub refused the write for a reason a retry cannot change: a 4xx other than timeout (408) and rate limit (429).
const isDefiniteRefusal = (status) => status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;

// File an intake issue once. Validates first, then looks for the marker (a retry after an uncertain create),
// creates only when no issue has it, and reads the issue back. Never reports a requested value as observed.
// With `upstream`, the issue goes to a repository the filer may not triage (the kit's): GitHub drops labels and the
// type of a filer without push access, and that filer cannot repair them. Readback differences are then notes, and
// the command succeeds once the issue exists.
export function fileRequest(draft, { gh, config, repo, requestId, since, upstream = false }) {
  const checked = validateIntakeDraft(draft, config);
  if (!checked.ok) return { ok: false, stage: "validate", errors: checked.errors };
  const id = requestId || randomUUID();
  if (!REQUEST_ID.test(id)) return { ok: false, stage: "validate", errors: [`invalid request id "${id}" (letters, digits and hyphens only)`] };
  const n = checked.normalized;
  const requested = { type: n.type, state: n.state, labels: n.labels };
  const body = appendRequestMarker(n.body, id);
  let found = findFiledByMarker(id, { gh, repo, since });
  let created = false;
  let typeRefused = "";
  if (!found) {
    const payload = { title: n.title, body, labels: n.createLabels, ...(n.type ? { type: n.type } : {}) };
    const create = (p) => gh(["api", "-X", "POST", `repos/${repo}/issues`, "--input", "-"], JSON.stringify(p));
    let raw;
    try {
      try {
        raw = create(payload);
      } catch (e) {
        // A repository without this issue type (or a filer who may not set it) refuses the type with HTTP 422. A
        // definite refusal wrote nothing, so one more create without the type is safe. Any other failure is not retried.
        if (!payload.type || httpStatusOf(e.message) !== 422) throw e;
        const untyped = { ...payload };
        delete untyped.type;
        typeRefused = payload.type;
        raw = create(untyped);
      }
    } catch (e) {
      if (/publication refused/.test(e.message)) return { ok: false, stage: "privacy", errors: [e.message] };
      if (isDefiniteRefusal(httpStatusOf(e.message))) return { ok: false, stage: "create", uncertain: false, requestId: id, errors: [`GitHub refused the create: ${e.message}`] };
      return {
        ok: false,
        stage: "create",
        uncertain: true,
        requestId: id,
        errors: [`create may or may not have reached GitHub: ${e.message}`],
        retry: `run the same command again with --request-id ${id}; it finds the issue by its marker and does not create a second one`,
      };
    }
    const made = typeof raw === "string" ? JSON.parse(raw || "{}") : raw;
    if (!Number.isInteger(made?.number)) {
      return { ok: false, stage: "create", uncertain: true, requestId: id, errors: ["create gave no issue number"], retry: `run the same command again with --request-id ${id}` };
    }
    found = { number: made.number, url: made.html_url ?? null };
    created = true;
  }
  const base = { requestId: id, created, recovered: !created, number: found.number, url: found.url };
  const priorityNames = (config.labels ?? []).filter((l) => l.group === "priority").map((l) => l.name);
  const priority = n.labels.find((l) => priorityNames.includes(l));
  let verify;
  try {
    verify = verifyRequest(found.number, { ...requested, ...(priority ? { priority } : {}) }, { gh, config, repo });
  } catch (e) {
    if (upstream) return { ...base, ok: true, stage: "readback", upstream: true, differences: [], recovery: [], note: `readback failed: ${e.message}` };
    const retry = ["apm-flow request verify", found.number, ...(n.type ? ["--type", shq(n.type)] : []), "--state", shq(n.state), ...(priority ? ["--priority", shq(priority)] : [])].join(" ");
    return { ...base, ok: false, stage: "readback", errors: [`readback failed: ${e.message}`], retry };
  }
  // GitHub refused the type (HTTP 422) and the create went on without it. A PATCH of the type would meet the same
  // refusal, so no recovery command is printed for it: the type has to be added to the repository first.
  const refusedNote = typeRefused ? `GitHub refused type ${typeRefused} (HTTP 422); the issue was filed without it. Add the type to the repository or organization, then set it by hand` : "";
  if (upstream) return { ...base, ok: true, stage: "readback", upstream: true, observed: verify.observed, differences: verify.differences, recovery: [], ...(refusedNote ? { note: refusedNote } : {}) };
  // An issue found by its marker may have moved on (the engine set Ready). Its state is no longer the intake
  // state, and that is no difference to repair: report it as found and never suggest moving it back.
  const moved = !created && verify.observed.state && !INTAKE_STATES.some((s) => s.toLowerCase() === verify.observed.state.toLowerCase());
  const differences = moved ? verify.differences.filter((d) => d.field !== "state") : verify.differences;
  const recovery = recoveryActionsFor(typeRefused ? differences.filter((d) => d.field !== "type") : differences, { repo, number: found.number, requested });
  const movedNote = moved ? `the issue is already in state ${verify.observed.state}; the state was left as it is` : "";
  const note = [movedNote, refusedNote].filter(Boolean).join("; ");
  return { ...base, ok: differences.length === 0, stage: "readback", observed: verify.observed, differences, recovery, ...(note ? { note } : {}) };
}

export function formatFile(result) {
  if (result.stage === "validate" || result.stage === "privacy") return result.errors.map((e) => `error: ${e}`).join("\n");
  const lines = [];
  if (result.number) lines.push(`#${result.number}: ${result.created ? "created" : "found by marker"} (request id ${result.requestId})${result.url ? ` ${result.url}` : ""}`);
  else lines.push(`request id ${result.requestId}`);
  for (const e of result.errors ?? []) lines.push(`error: ${e}`);
  if (result.observed) lines.push(`observed: type=${result.observed.type ?? "none"} state=${result.observed.state ?? "none"} priority=${result.observed.priority ?? "none"}`);
  if (result.note) lines.push(`note: ${result.note}`);
  for (const d of result.differences ?? []) lines.push(result.upstream ? `note: ${d.message} (the kit's maintainer triages it)` : `- ${d.message}`);
  for (const a of result.recovery ?? []) lines.push(`recover: ${a}`);
  if (result.retry) lines.push(`retry: ${result.retry}`);
  return lines.join("\n");
}

export function formatCheck(result) {
  if (result.ok) {
    const n = result.normalized;
    const parts = [`state: ${n.state}`];
    if (n.type) parts.push(`type: ${n.type}`);
    if (n.labels.length) parts.push(`labels: ${n.labels.join(", ")}`);
    return `ok (${parts.join("; ")})`;
  }
  return result.errors.map((e) => `error: ${e}`).join("\n");
}

export function formatVerify(result) {
  const obs = result.observed;
  const header = `#${result.number}: ${result.ok ? "ok" : `${result.differences.length} difference(s)`}`;
  const obsLine = `observed: type=${obs.type ?? "none"} state=${obs.state ?? "none"} priority=${obs.priority ?? "none"}`;
  if (result.ok) return `${header}\n${obsLine}`;
  return [header, obsLine, ...result.differences.map((d) => `- ${d.message}`)].join("\n");
}

// Load repository config for request check/verify: uses the active profile when present,
// otherwise reads .github/apm.example.yml so read-only checks work in CI or fresh checkouts.
// The draft of `request check` and `request file`: the --file JSON with the option values put over it.
export function mergeDraft(base, { title, body, type, state, labels = [] }) {
  return {
    ...base,
    ...(title !== undefined ? { title } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(type !== undefined ? { type } : {}),
    ...(state !== undefined ? { state } : {}),
    ...(labels.length ? { labels: [...(Array.isArray(base.labels) ? base.labels : []), ...labels] } : {}),
  };
}

const MAX_DRAFT_FILE = 256 * 1024;

// What the maintainer's card shows for a held `apm-flow request file` line: { repo, title, type, labels, body } of the
// draft, or { error } when it cannot be read. `words` are the words of the command; the draft file is read from `cwd`
// (the run's working directory), never outside it, and only as JSON of a bounded size. Never throws: a card with an
// error still lets the maintainer decline. `repo` is the repository the command files into: this one, or the kit's
// repository with --upstream (`kitRepoName`).
export function draftFacts(words, { cwd, repo = null, kitRepoName = null }) {
  const at = words.findIndex((w, i) => w === "request" && words[i + 1] === "file");
  const args = at < 0 ? [] : words.slice(at + 2);
  const stop = args.indexOf("--");
  const opts = stop >= 0 ? args.slice(0, stop) : args;
  const values = (name) => opts.flatMap((w, i) => (w === name && i + 1 < opts.length ? [opts[i + 1]] : []));
  const first = (name) => values(name)[0];
  const target = opts.includes("--upstream") ? kitRepoName : repo;
  try {
    // The engine does not run the shell: a word with an expansion would show the wrong draft.
    if (opts.some((w) => /[$`]/.test(w))) throw new Error("the command uses a shell expansion, so the draft is what the shell makes of it when the command runs");
    let base = {};
    const file = first("--file");
    if (file !== undefined) {
      if (file === "-") throw new Error("the draft comes from stdin");
      const abs = fs.realpathSync(path.resolve(cwd || ".", file));
      const root = fs.realpathSync(path.resolve(cwd || "."));
      if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error("the draft file is outside the working directory");
      if (fs.statSync(abs).size > MAX_DRAFT_FILE) throw new Error("the draft file is too large");
      base = JSON.parse(fs.readFileSync(abs, "utf8"));
      if (!base || typeof base !== "object" || Array.isArray(base)) throw new Error("expected a JSON object");
    }
    const d = mergeDraft(base, { title: first("--title"), body: first("--body"), type: first("--type"), state: first("--state"), labels: values("--label") });
    return { repo: target, title: d.title ?? null, type: d.type ?? null, labels: Array.isArray(d.labels) ? d.labels : [], body: d.body ?? null };
  } catch (e) {
    return { repo: target, error: String(e?.message || e) };
  }
}

export function loadRequestConfig(root) {
  try {
    return loadConfig(root);
  } catch {
    const exampleFile = path.join(root, EXAMPLE_PATH);
    if (!fs.existsSync(exampleFile)) throw new Error(`missing ${EXAMPLE_PATH}`);
    const { config, errors } = parseConfig(fs.readFileSync(exampleFile, "utf8"));
    if (!config || errors.length) throw new Error(errors.join("; ") || `invalid ${EXAMPLE_PATH}`);
    return { ...config, root };
  }
}

// `kit` is { packageRoot, version } of the installed CLI. `rootFor(upstream)` gives the directory gh runs in: the
// repository root, or (with --upstream, which needs no local repository) the current directory outside one.
export function runRequestCli({ sub, rootFor, kit, flag, option, options, positional, fail, makeGh, repoSlug, log }) {
  const upstream = flag("--upstream");
  if (upstream && sub === "verify") fail("apm-flow request verify: --upstream applies to 'request check' and 'request file' only");
  let root;
  let config;
  let repo;
  const runner = () => {
    const g = makeGh(root);
    return (args, input) => (input === undefined ? g.gh(...args) : g.ghInput(args, input));
  };
  try {
    root = rootFor(upstream);
    if (upstream) {
      repo = kitRepo(readPackage(kit.packageRoot));
      config = loadUpstreamConfig(runner(), repo, root);
    } else {
      config = loadRequestConfig(root);
      repo = sub === "check" ? undefined : repoSlug(config.root);
    }
  } catch (e) {
    fail(`apm-flow request ${sub}: ${e.message}`);
  }
  const jsonOut = flag("--json");
  const filePath = option("--file", "");
  const readJsonFile = (p) => {
    if (!p) return {};
    try {
      const text = p === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(p, "utf8");
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
      return parsed;
    } catch (e) {
      fail(`apm-flow request ${sub}: cannot read --file ${p}: ${e.message}`);
    }
  };
  // The environment lines of --upstream: versions only, left out with --no-env.
  const withEnv = (draft) => (upstream && !flag("--no-env") ? { ...draft, body: withEnvironment(draft.body, environment(kit.version)) } : draft);
  if (sub === "file") {
    const base = readJsonFile(filePath);
    const title = option("--title", undefined);
    const body = option("--body", undefined);
    const type = option("--type", undefined);
    const state = option("--state", undefined);
    const draft = mergeDraft(base, { title, body, type, state, labels: options("--label") });
    let result;
    try {
      result = fileRequest(withEnv(draft), { gh: runner(), config, repo, upstream, requestId: option("--request-id", "") || undefined, since: option("--since", "") || undefined });
    } catch (e) {
      fail(`apm-flow request file: ${e.message}`);
    }
    log(jsonOut ? JSON.stringify(result, null, 2) : formatFile(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  if (sub === "check") {
    const base = readJsonFile(filePath);
    const title = option("--title", undefined);
    const body = option("--body", undefined);
    const type = option("--type", undefined);
    const state = option("--state", undefined);
    const draft = mergeDraft(base, { title, body, type, state, labels: options("--label") });
    const result = checkRequest(withEnv(draft), config);
    log(jsonOut ? JSON.stringify(result, null, 2) : formatCheck(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  if (sub === "verify") {
    const base = readJsonFile(filePath);
    const type = option("--type", undefined);
    const state = option("--state", undefined);
    const priority = option("--priority", undefined);
    const parentRaw = option("--parent", undefined);
    const milestone = option("--milestone", undefined);
    const cliProjects = options("--project");
    const cliDeps = options("--depends-on").map(Number);
    const pos = positional(2);
    const n = Number(pos[0]);
    if (!Number.isInteger(n) || n < 1) fail("apm-flow request verify <n> [--file <path|->] [--type <t>] [--state <s>] [--priority <p>] [--parent <n>] [--milestone <m>] [--project <p>]... [--depends-on <n>]... [--json]");
    if (parentRaw !== undefined && (!Number.isInteger(Number(parentRaw)) || Number(parentRaw) < 1)) fail("apm-flow request verify: --parent must be a positive integer");
    if (cliDeps.some((d) => !Number.isInteger(d) || d < 1)) fail("apm-flow request verify: --depends-on must be a positive integer");
    const requested = {
      ...base,
      ...(type !== undefined ? { type } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(parentRaw !== undefined ? { parent: Number(parentRaw) } : {}),
      ...(milestone !== undefined ? { milestone } : {}),
      ...(cliProjects.length ? { projects: [...(Array.isArray(base.projects) ? base.projects : []), ...cliProjects] } : {}),
      ...(cliDeps.length ? { dependencies: [...(Array.isArray(base.dependencies) ? base.dependencies : []), ...cliDeps] } : {}),
    };
    let result;
    try {
      result = verifyRequest(n, requested, { gh: runner(), config, repo });
    } catch (e) {
      fail(`apm-flow request verify: ${e.message}`);
    }
    log(jsonOut ? JSON.stringify(result, null, 2) : formatVerify(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  fail("apm-flow request: use 'request check', 'request verify <n>' or 'request file'");
}
