// Read-only CLI support for `apm-flow request check` and `apm-flow request verify <n>`.
// Uses shared/intake.mjs for validation and discrepancy comparison; injectable gh and config for fixture tests.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DUPLICATE_TITLE_MODES, EPIC_ITEM_LABEL, INTAKE_STATES, REQUEST_ID, appendRequestMarker, findDuplicateOpenIssues, markerOf, requestMarker, validateEpicDraft, validateIntakeDraft, verifyIntakeIssue } from "../../shared/intake.mjs";
import { ignore } from "../../shared/ignore.mjs";
import { sameName } from "../../shared/helpers.mjs";
import { labelNames } from "../../shared/queue-order.mjs";
import { fileChildren, filedChildren } from "./children.mjs";
import YAML from "yaml";
import { applyRenamedKeys, validateHomeFile } from "../../shared/config-schema.mjs";
import { EXAMPLE_PATH, loadConfig, parseConfig } from "./config.mjs";
import { pickRepoConfig, readRepoConfigText, REPO_CONFIG_PATH, REPO_CONFIG_PATHS, W1 } from "../../shared/repo-config.mjs";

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

// parseConfig, plus the home check that the loader runs for a file of the new layout (section P7): a key outside the
// home `repo` is an error there. The old file keeps its current checks.
function parseRepoConfigText(text, rel, legacy) {
  const parsed = parseConfig(text);
  if (!parsed.config || legacy) return parsed;
  const raw = applyRenamedKeys(YAML.parse(text) ?? {}).raw;
  const home = validateHomeFile(raw, { home: "repo", label: rel });
  return home.errors.length ? { ...parsed, config: null, errors: [...parsed.errors, ...home.errors] } : parsed;
}

// The kit repository's own shared config, read through gh: its labels and issue types decide the check, not the
// local repository's. Throws before any write when the file cannot be read or parsed.
export function loadUpstreamConfig(gh, repo, root) {
  // The new path first; only a 404 falls through to the old path (section P6). Any other failure names the path it hit.
  let at = REPO_CONFIG_PATH;
  let found;
  try {
    found = readRepoConfigText((rel) => {
      at = rel;
      try {
        return String(gh(["api", `repos/${repo}/contents/${rel}`, "-H", "Accept: application/vnd.github.raw"]));
      } catch (e) {
        if (/\b404\b|Not Found/i.test(String(e?.stderr ?? e?.message ?? e))) return null;
        throw e;
      }
    });
  } catch (e) {
    throw new Error(`cannot read ${at} of ${repo}: ${e.message}`);
  }
  if (!found) throw new Error(`cannot read ${REPO_CONFIG_PATHS.join(" or ")} of ${repo}: neither exists`);
  const { config, errors, warnings } = parseRepoConfigText(found.text, found.path, found.legacy);
  if (!config || errors.length) throw new Error(`invalid ${found.path} of ${repo}: ${errors.join("; ") || "no config"}`);
  return withWarnings({ ...config, root }, [...(found.legacy ? [`${repo}: ${W1}`] : []), ...warnings.map((w) => `${repo}: ${w}`)]);
}

// The config warnings ride on a non-enumerable property, the way loadConfig carries them (config.v2.warnings).
const withWarnings = (config, warnings) => Object.defineProperty(config, "v2", { value: { warnings }, enumerable: false });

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

// An epic draft has `items` (shared/intake.mjs validateEpicDraft).
const isEpicDraft = (draft) => draft?.items !== undefined;

const duplicateTitleModeOf = (config) => {
  const mode = config?.intake?.duplicateTitle;
  return DUPLICATE_TITLE_MODES.includes(mode) ? mode : "warn";
};

const formatDuplicateMatch = (issue, prefix = "") =>
  `${prefix}open issue with the same normalized title: #${issue.number} ${String(issue.title ?? "").trim()}`;

function listOpenIssues({ gh, repo }) {
  const raw = gh(["api", `repos/${repo}/issues?state=open&per_page=100`, "--paginate", "--slurp"]);
  const pages = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
  return (pages || []).flat().filter((i) => i && !i.pull_request && String(i.state || "").toLowerCase() !== "closed");
}

function duplicateTitleMessages(normalized, openIssues, excludeId = null) {
  let candidates = openIssues;
  if (excludeId) {
    const ownMarkers = new Set([excludeId, ...(normalized.items ?? []).map((item) => `${excludeId}-${item.key}`)]);
    candidates = openIssues.filter((i) => !ownMarkers.has(markerOf(i?.body)));
  }
  const messages = findDuplicateOpenIssues(normalized.title, candidates).map((m) => formatDuplicateMatch(m));
  for (const item of normalized.items ?? []) {
    for (const m of findDuplicateOpenIssues(item.title, candidates)) {
      messages.push(formatDuplicateMatch(m, `item ${item.key}: `));
    }
  }
  return messages;
}

function resolveDuplicateCheck(checked, config, { openIssues, gh, repo, excludeId = null, skipOnError = false } = {}) {
  const mode = duplicateTitleModeOf(config);
  if (!checked.ok || mode === "off") return { mode, messages: [] };
  let issues = Array.isArray(openIssues) ? openIssues : null;
  if (!issues) {
    if (typeof gh !== "function" || !repo) return { mode, messages: [] };
    try {
      issues = listOpenIssues({ gh, repo });
    } catch (e) {
      if (!skipOnError) throw e;
      ignore("duplicate title lookup skipped", e);
      return { mode, messages: [] };
    }
  }
  return { mode, messages: duplicateTitleMessages(checked.normalized, issues, excludeId) };
}

function optionalCheckTarget({ upstream, repo, config, root, makeGh, repoSlug }) {
  let slug = repo;
  if (!upstream && !slug) {
    try {
      slug = repoSlug(config.root);
    } catch (e) {
      ignore("no repository slug for request check duplicate lookup", e);
      return {};
    }
  }
  if (!slug || slug.startsWith("local/")) return {};
  let g;
  try {
    g = makeGh(root);
  } catch (e) {
    ignore("gh runner unavailable for request check duplicate lookup", e);
    return {};
  }
  if (typeof g?.gh !== "function") return {};
  return { repo: slug, gh: (args, input) => (input === undefined ? g.gh(...args) : g.ghInput(args, input)) };
}

export function checkRequest(draft, config, opts = {}) {
  const checked = isEpicDraft(draft) ? validateEpicDraft(draft, config) : validateIntakeDraft(draft, config);
  if (!checked.ok) return checked;
  const dup = resolveDuplicateCheck(checked, config, { ...opts, skipOnError: true });
  if (!dup.messages.length) return checked;
  if (dup.mode === "error") return { ...checked, ok: false, errors: [...checked.errors, ...dup.messages] };
  return { ...checked, warnings: dup.messages };
}

export function verifyRequest(number, requested, { gh, config, repo }) {
  const observed = fetchObservedIssue(number, { gh, config, repo });
  const result = verifyIntakeIssue(requested, observed, config);
  return {
    number: observed.number,
    url: observed.url,
    labels: observed.labels,
    ...result,
  };
}

// The issues this tool may have filed earlier (open and closed, pull requests excluded). Scoped to the creator when
// the login is known, else to `since` when given.
export function listFiledIssues({ gh, repo, since }) {
  let login = "";
  try {
    login = String(gh(["api", "user", "--jq", ".login"]) || "").trim();
  } catch {
    login = "";
  }
  const scope = login ? `&creator=${encodeURIComponent(login)}` : since ? `&since=${encodeURIComponent(since)}` : "";
  const raw = gh(["api", `repos/${repo}/issues?state=all&per_page=100${scope}`, "--paginate", "--slurp"]);
  const pages = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
  return (pages || []).flat().filter((i) => !i.pull_request);
}

// Find an issue this tool filed earlier: the last line of its body carries the request marker.
export function findFiledByMarker(requestId, { gh, repo, since }) {
  const hit = listFiledIssues({ gh, repo, since }).find((i) => markerOf(i.body) === requestId);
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
  const drop = (Array.isArray(observed) ? observed : observed ? [observed] : []).filter((o) => !sameName(o, wanted));
  return [...drop.map(del), `gh api -X POST ${labels} -f ${shq(`labels[]=${wanted}`)}`];
}

// The commands that repair one difference between the requested and the observed issue.
export function recoveryActionsFor(differences, { repo, number, requested }) {
  const byHand = (d) => [`check ${d.field} of issue #${number} by hand`];
  // One handler per field; a field with no handler, or a priority with nothing requested, is checked by hand.
  const handlers = {
    type: () => [`gh api -X PATCH repos/${repo}/issues/${number} -f ${shq(`type=${requested.type}`)}`],
    state: (d) => swapLabel(repo, number, d.observed, requested.state),
    priority: (d) => (d.requested ? swapLabel(repo, number, d.observed, d.requested) : byHand(d)),
    label: (d) => [`gh api -X POST repos/${repo}/issues/${number}/labels -f ${shq(`labels[]=${d.requested}`)}`],
    parent: (d) => [`gh api -X POST repos/${repo}/issues/${d.requested}/sub_issues -F sub_issue_id=$(gh api repos/${repo}/issues/${number} --jq .id)`],
    dependencies: (d) => d.requested.filter((x) => !d.observed.includes(x)).map((dep) => `add the line 'Depends on #${dep}' to the body of issue #${number} by hand`),
  };
  return differences.flatMap((d) => (Object.hasOwn(handlers, d.field) ? handlers[d.field] : byHand)(d));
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
// One create call. Returns { made, typeRefused } or { failure }, the failure being the result the caller returns.
function createIssue(payload, { gh, repo, id }) {
  const create = (p) => gh(["api", "-X", "POST", `repos/${repo}/issues`, "--input", "-"], JSON.stringify(p));
  let raw;
  let typeRefused = "";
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
    if (/publication refused/.test(e.message)) return { failure: { ok: false, stage: "privacy", errors: [e.message] } };
    if (isDefiniteRefusal(httpStatusOf(e.message))) return { failure: { ok: false, stage: "create", uncertain: false, requestId: id, errors: [`GitHub refused the create: ${e.message}`] } };
    return {
      failure: {
        ok: false,
        stage: "create",
        uncertain: true,
        requestId: id,
        errors: [`create may or may not have reached GitHub: ${e.message}`],
        retry: `run the same command again with --request-id ${id}; it finds the issue by its marker and does not create a second one`,
      },
    };
  }
  const made = typeof raw === "string" ? JSON.parse(raw || "{}") : raw;
  if (!Number.isInteger(made?.number)) {
    return { failure: { ok: false, stage: "create", uncertain: true, requestId: id, errors: ["create gave no issue number"], retry: `run the same command again with --request-id ${id}` } };
  }
  return { made, typeRefused };
}

// An issue found by its marker may have moved on (the engine set Ready). Its state is no longer the intake state,
// and that is no difference to repair: report it as found and never suggest moving it back.
// One label difference for each wanted label the issue lacks, so a missing size cannot hide a missing mode.
const missingLabelDifferences = (have, wanted) =>
  wanted.filter((w) => w && !have.some((l) => sameName(l, w))).map((w) => ({ field: "label", requested: w, observed: null, message: `label: requested "${w}", observed none` }));

// After a failed readback, `request verify` cannot check a requested mode label (it has no label option). With a mode
// wanted, the retry is the same `request file` again: it finds the issue by its marker and reads it back in full.
const rerunRetry = (id) => `run the same command again with --request-id ${id}; it finds the issue by its marker and reads it back in full, with the mode label`;

function readBackIssue(number, requested, { gh, config, repo, created, wantLabels, rerunId = null }) {
  let verify;
  try {
    verify = verifyRequest(number, requested, { gh, config, repo });
  } catch (e) {
    const retry = rerunId ? rerunRetry(rerunId) : ["apm-flow request verify", number, ...(requested.type ? ["--type", shq(requested.type)] : []), "--state", shq(requested.state), ...(requested.priority ? ["--priority", shq(requested.priority)] : [])].join(" ");
    return { number, ok: false, errors: [`readback failed: ${e.message}`], retry };
  }
  const moved = !created && verify.observed.state && !INTAKE_STATES.some((s) => sameName(s, verify.observed.state));
  const differences = moved ? verify.differences.filter((d) => d.field !== "state") : [...verify.differences];
  differences.push(...missingLabelDifferences(verify.labels, wantLabels));
  const recovery = recoveryActionsFor(differences, { repo, number, requested });
  return { number, url: verify.url, ok: differences.length === 0, observed: verify.observed, differences, recovery, ...(moved ? { note: `the issue is already in state ${verify.observed.state}; the state was left as it is` } : {}) };
}

// File an epic and its items once. The epic carries the request marker on its last line and each item carries
// `<id>-<key>`, so a rerun with the same id finds what an earlier run filed and files the rest.
function fileEpic(draft, { gh, config, repo, requestId, since }) {
  const checked = validateEpicDraft(draft, config);
  if (!checked.ok) return { ok: false, stage: "validate", errors: checked.errors };
  const id = requestId || randomUUID();
  if (!REQUEST_ID.test(id)) return { ok: false, stage: "validate", errors: [`invalid request id "${id}" (letters, digits and hyphens only)`] };
  const dup = resolveDuplicateCheck(checked, config, { gh, repo, excludeId: id });
  if (dup.messages.length && dup.mode === "error") return { ok: false, stage: "validate", errors: dup.messages };
  const warnings = dup.mode === "warn" ? dup.messages : [];
  const n = checked.normalized;
  const issues = listFiledIssues({ gh, repo, since });
  const hit = issues.find((i) => markerOf(i.body) === id);
  let epic;
  let created = false;
  if (hit) {
    epic = { number: hit.number, url: hit.html_url ?? null, body: hit.body ?? "", labels: labelNames(hit) };
  } else {
    const payload = { title: n.title, body: appendRequestMarker(n.body, id), labels: [...n.createLabels, EPIC_ITEM_LABEL], ...(n.type ? { type: n.type } : {}) };
    const r = createIssue(payload, { gh, repo, id });
    if (r.failure) return r.failure;
    epic = { number: r.made.number, url: r.made.html_url ?? null, body: payload.body, labels: payload.labels };
    created = true;
  }
  // The shape fileChildren reads: json(...args) and gh(...args) over the string runner, with the repository filled in.
  const fill = (args) => args.map((a) => (String(a).startsWith("repos/{owner}/{repo}") ? `repos/${repo}${String(a).slice("repos/{owner}/{repo}".length)}` : a));
  const g = {
    gh: (...args) => gh(fill(args)),
    json: (...args) => JSON.parse(gh(fill(args)) || "null"),
    openIssues: () => listOpenIssues({ gh, repo }),
  };
  let filed;
  try {
    filed = fileChildren(g, config, { labels: epic.labels, body: epic.body }, epic.number, n.items, n.state, {
      trailer: requestMarker(id),
      existing: (key) => issues.find((i) => markerOf(i.body) === `${id}-${key}`)?.number ?? null,
      itemTrailer: (key) => requestMarker(`${id}-${key}`),
    });
  } catch (e) {
    return {
      ok: false,
      stage: "create",
      uncertain: true,
      requestId: id,
      number: epic.number,
      url: epic.url,
      created,
      errors: [`filing the items stopped: ${e.message}`],
      retry: `run the same command again with --request-id ${id}; it finds the epic and the items filed so far by their markers and files only the rest`,
    };
  }
  const nums = { ...filedChildren(epic.body), ...Object.fromEntries(filed.map((f) => [f.key, f.issue])) };
  const priorityNames = (config.labels ?? []).filter((l) => l.group === "priority").map((l) => l.name);
  const priority = n.labels.find((l) => priorityNames.includes(l));
  const epicRead = readBackIssue(epic.number, { type: n.type, state: n.state, ...(priority ? { priority } : {}) }, { gh, config, repo, created, wantLabels: [EPIC_ITEM_LABEL] });
  const items = n.items.map((it) => {
    const now = filed.find((f) => f.key === it.key);
    const deps = it.dependsOn.map((d) => (typeof d === "number" ? d : nums[d])).filter((d) => d !== nums[it.key]);
    const requested = { type: it.type, state: n.state, ...(priority ? { priority } : {}), parent: epic.number, dependencies: deps };
    // An item an earlier run created (found by its marker) is not created now, and may be past intake.
    const madeNow = Boolean(now) && !now.reused;
    const r = readBackIssue(nums[it.key], requested, { gh, config, repo, created: madeNow, wantLabels: [it.size, it.mode], rerunId: it.mode ? id : null });
    // Native relations are best effort at create time: report a blocked-by relation that failed (the parent check covers the sub-issue).
    // A reused item may have the relation already, and GitHub refuses a duplicate: the Depends on lines carry the check.
    const relations = now?.reused ? [] : (now?.relationErrors ?? []).filter((m) => !m.startsWith("sub-issue"));
    const diffs = [...(r.differences ?? []), ...relations.map((m) => ({ field: "relation", requested: m, observed: null, message: `relation: ${m}` }))];
    return { key: it.key, ...r, created: madeNow, ...(r.differences ? { differences: diffs, ok: diffs.length === 0, recovery: recoveryActionsFor(diffs, { repo, number: nums[it.key], requested }) } : {}) };
  });
  const ok = [epicRead, ...items].every((r) => r.ok);
  return { ok, stage: "readback", requestId: id, created, recovered: !created, number: epic.number, url: epic.url, epic: { created, ...epicRead }, items, ...(warnings.length ? { warnings } : {}) };
}

// With `upstream`, the issue goes to a repository the filer may not triage (the kit's): GitHub drops labels and the
// type of a filer without push access, and that filer cannot repair them. Readback differences are then notes, and
// the command succeeds once the issue exists.
export function fileRequest(draft, { gh, config, repo, requestId, since, upstream = false }) {
  if (isEpicDraft(draft)) {
    if (upstream) return { ok: false, stage: "validate", errors: ["an epic draft cannot be filed with --upstream"] };
    return fileEpic(draft, { gh, config, repo, requestId, since });
  }
  const checked = validateIntakeDraft(draft, config);
  if (!checked.ok) return { ok: false, stage: "validate", errors: checked.errors };
  const id = requestId || randomUUID();
  if (!REQUEST_ID.test(id)) return { ok: false, stage: "validate", errors: [`invalid request id "${id}" (letters, digits and hyphens only)`] };
  const dup = resolveDuplicateCheck(checked, config, { gh, repo, excludeId: id });
  if (dup.messages.length && dup.mode === "error") return { ok: false, stage: "validate", errors: dup.messages };
  const warnings = dup.mode === "warn" ? dup.messages : [];
  const n = checked.normalized;
  const requested = { type: n.type, state: n.state, labels: n.labels };
  const body = appendRequestMarker(n.body, id);
  let found = findFiledByMarker(id, { gh, repo, since });
  let created = false;
  let typeRefused = "";
  if (!found) {
    const payload = { title: n.title, body, labels: n.createLabels, ...(n.type ? { type: n.type } : {}) };
    const r = createIssue(payload, { gh, repo, id });
    if (r.failure) return r.failure;
    typeRefused = r.typeRefused;
    found = { number: r.made.number, url: r.made.html_url ?? null };
    created = true;
  }
  const base = { requestId: id, created, recovered: !created, number: found.number, url: found.url, ...(warnings.length ? { warnings } : {}) };
  const priorityNames = (config.labels ?? []).filter((l) => l.group === "priority").map((l) => l.name);
  const priority = n.labels.find((l) => priorityNames.includes(l));
  let verify;
  try {
    verify = verifyRequest(found.number, { ...requested, ...(priority ? { priority } : {}) }, { gh, config, repo });
  } catch (e) {
    if (upstream) return { ...base, ok: true, stage: "readback", upstream: true, differences: [], recovery: [], note: `readback failed: ${e.message}` };
    const retry = n.mode ? rerunRetry(id) : ["apm-flow request verify", found.number, ...(n.type ? ["--type", shq(n.type)] : []), "--state", shq(n.state), ...(priority ? ["--priority", shq(priority)] : [])].join(" ");
    return { ...base, ok: false, stage: "readback", errors: [`readback failed: ${e.message}`], retry };
  }
  verify = { ...verify, differences: [...verify.differences, ...missingLabelDifferences(verify.labels, [n.mode])] };
  // GitHub refused the type (HTTP 422) and the create went on without it. A PATCH of the type would meet the same
  // refusal, so no recovery command is printed for it: the type has to be added to the repository first.
  const refusedNote = typeRefused ? `GitHub refused type ${typeRefused} (HTTP 422); the issue was filed without it. Add the type to the repository or organization, then set it by hand` : "";
  if (upstream) return { ...base, ok: true, stage: "readback", upstream: true, observed: verify.observed, differences: verify.differences, recovery: [], ...(refusedNote ? { note: refusedNote } : {}) };
  // An issue found by its marker may have moved on (the engine set Ready). Its state is no longer the intake
  // state, and that is no difference to repair: report it as found and never suggest moving it back.
  const moved = !created && verify.observed.state && !INTAKE_STATES.some((s) => sameName(s, verify.observed.state));
  const differences = moved ? verify.differences.filter((d) => d.field !== "state") : verify.differences;
  const recovery = recoveryActionsFor(typeRefused ? differences.filter((d) => d.field !== "type") : differences, { repo, number: found.number, requested });
  const movedNote = moved ? `the issue is already in state ${verify.observed.state}; the state was left as it is` : "";
  const note = [movedNote, refusedNote].filter(Boolean).join("; ");
  return { ...base, ok: differences.length === 0, stage: "readback", observed: verify.observed, differences, recovery, ...(note ? { note } : {}) };
}

// The lines for one filed issue of an epic request.
function formatIssueBlock(label, r) {
  const lines = [`${label} #${r.number}: ${r.created ? "created" : "found by marker"}${r.url ? ` ${r.url}` : ""}`];
  for (const e of r.errors ?? []) lines.push(`error: ${e}`);
  if (r.observed) lines.push(`observed: type=${r.observed.type ?? "none"} state=${r.observed.state ?? "none"} priority=${r.observed.priority ?? "none"}`);
  if (r.note) lines.push(`note: ${r.note}`);
  for (const d of r.differences ?? []) lines.push(`- ${d.message}`);
  for (const a of r.recovery ?? []) lines.push(`recover: ${a}`);
  if (r.retry) lines.push(`retry: ${r.retry}`);
  return lines;
}

export function formatFile(result) {
  if (result.stage === "validate" || result.stage === "privacy") return result.errors.map((e) => `error: ${e}`).join("\n");
  if (result.epic) {
    return [
      `request id ${result.requestId}: ${result.ok ? "ok" : "differences found"}`,
      ...(result.warnings ?? []).map((w) => `warning: ${w}`),
      ...formatIssueBlock("epic", result.epic),
      ...result.items.flatMap((i) => formatIssueBlock(`item ${i.key}`, i)),
    ].join("\n");
  }
  const lines = [];
  if (result.number) lines.push(`#${result.number}: ${result.created ? "created" : "found by marker"} (request id ${result.requestId})${result.url ? ` ${result.url}` : ""}`);
  else lines.push(`request id ${result.requestId}`);
  for (const w of result.warnings ?? []) lines.push(`warning: ${w}`);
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
    if (n.mode) parts.push(`mode: ${n.mode}`);
    if (n.items) parts.push(`epic with ${n.items.length} item${n.items.length === 1 ? "" : "s"}: ${n.items.map((i) => i.key).join(", ")}`);
    const head = `ok (${parts.join("; ")})`;
    if (!result.warnings?.length) return head;
    return [head, ...result.warnings.map((w) => `warning: ${w}`)].join("\n");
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

// Load repository config for request check/verify: uses the active profile when present.
// Otherwise it tries .github/apm/config.yml first and .github/apm.example.yml second (with a warning) so read-only checks work in CI or fresh checkouts.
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

// The options of a `request file` line (the words after `file`, up to `--`).
function fileOptions(words) {
  const at = words.findIndex((w, i) => w === "request" && words[i + 1] === "file");
  const args = at < 0 ? [] : words.slice(at + 2);
  const stop = args.indexOf("--");
  return stop >= 0 ? args.slice(0, stop) : args;
}

// The real path of the draft file a `request file` line names, inside `cwd` (the run's working directory) and no
// larger than MAX_DRAFT_FILE. Throws with the reason. The engine does not run the shell, so a line with an expansion is
// refused. `expansion` is the parse's answer (see expandsInWords): text in single quotes is not an expansion. Without it
// (a line that did not parse) any `$`, backtick, `*`, `?` or `[` in a word counts, and so does a `~` that starts a word.
function resolveDraftFile(opts, cwd, expansion, option = "--file") {
  if (expansion ?? opts.some((w) => /[$`*?[]|^~/.test(w))) throw new Error("the command uses a shell expansion, so the draft is what the shell makes of it when the command runs");
  const i = opts.indexOf(option);
  const file = i >= 0 && i + 1 < opts.length ? opts[i + 1] : undefined;
  if (file === undefined) return null;
  const what = option === "--file" ? "draft" : "body";
  if (file === "-") throw new Error(`the ${what} comes from stdin`);
  const abs = fs.realpathSync(path.resolve(cwd || ".", file));
  const root = fs.realpathSync(path.resolve(cwd || "."));
  if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error(`the ${what} file is outside the working directory`);
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error(`the ${what} file is not a regular file`);
  if (st.size > MAX_DRAFT_FILE) throw new Error(`the ${what} file is too large`);
  return abs;
}

function readDraftObject(abs) {
  const base = JSON.parse(fs.readFileSync(abs, "utf8"));
  if (!base || typeof base !== "object" || Array.isArray(base)) throw new Error("expected a JSON object");
  return base;
}

// The draft a `request file` line files: the --file JSON with the option values put over it, as runRequestCli builds it.
// Read from `cwd` (the run's working directory), never outside it, and only as JSON of a bounded size. Throws with the
// reason when the line cannot be read here (a shell expansion, stdin, a path outside `cwd`).
export function draftOf(words, { cwd, expansion }) {
  const opts = fileOptions(words);
  const values = (name) => opts.flatMap((w, i) => (w === name && i + 1 < opts.length ? [opts[i + 1]] : []));
  const first = (name) => values(name)[0];
  const abs = resolveDraftFile(opts, cwd, expansion);
  const base = abs ? readDraftObject(abs) : {};
  if (opts.includes("--body") && opts.includes("--body-file")) throw new Error("--body and --body-file cannot be used together");
  const bodyAbs = resolveDraftFile(opts, cwd, expansion, "--body-file");
  const body = bodyAbs ? fs.readFileSync(bodyAbs, "utf8") : first("--body");
  return mergeDraft(base, { title: first("--title"), body, type: first("--type"), state: first("--state"), labels: values("--label") });
}

// The options of a `request file` line that are no part of the draft: { upstream, noEnv, requestId, since }.
export function fileFlags(words) {
  const opts = fileOptions(words);
  const value = (name) => { const i = opts.indexOf(name); return i >= 0 && i + 1 < opts.length ? opts[i + 1] : undefined; };
  return { upstream: opts.includes("--upstream"), noEnv: opts.includes("--no-env"), requestId: value("--request-id") || undefined, since: value("--since") || undefined };
}

// The edit of a held filing: title, type, labels and body replace those keys of the draft, every other key stays.
// Throws with `code: "INVALID_DRAFT"`.
export function applyDraftEdit(draft, edit) {
  const fail = (message) => Object.assign(new Error(message), { code: "INVALID_DRAFT" });
  if (!edit || typeof edit !== "object" || Array.isArray(edit)) throw fail("the edited draft must be a JSON object");
  const unknown = Object.keys(edit).filter((k) => !["title", "type", "labels", "body"].includes(k));
  if (unknown.length) throw fail(`the edited draft has no field ${unknown.join(", ")}`);
  if ("title" in edit && typeof edit.title !== "string") throw fail("title must be a string");
  if ("body" in edit && typeof edit.body !== "string") throw fail("body must be a string");
  if ("type" in edit && edit.type !== null && typeof edit.type !== "string") throw fail("type must be a string");
  if ("labels" in edit && (!Array.isArray(edit.labels) || edit.labels.some((l) => typeof l !== "string"))) throw fail("labels must be a list of strings");
  const next = { ...draft, ...edit };
  if (Buffer.byteLength(JSON.stringify(next)) > MAX_DRAFT_FILE) throw fail("the edited draft is too large");
  return next;
}

// What the maintainer's card shows for a draft: { repo, title, type, labels, body }.
export const draftView = (d, repo) => ({ repo, title: d.title ?? null, type: d.type ?? null, labels: Array.isArray(d.labels) ? d.labels : [], body: d.body ?? null });

// What the card shows for a held `apm-flow request file` line: the draft view, or { repo, error } when the line cannot be
// read here. Never throws. `repo` is the repository the command files into: this one, or the kit's repository with
// --upstream (`kitRepoName`).
export function draftFacts(words, { cwd, repo = null, kitRepoName = null, expansion }) {
  const target = fileOptions(words).includes("--upstream") ? kitRepoName : repo;
  try {
    return draftView(draftOf(words, { cwd, expansion }), target);
  } catch (e) {
    return { repo: target, error: String(e?.message || e) };
  }
}

export function loadRequestConfig(root, env = process.env) {
  try {
    return loadConfig(root, { env });
  } catch {
    const pick = pickRepoConfig((rel) => fs.existsSync(path.join(root, rel)));
    if (!pick.path) throw new Error(`missing ${REPO_CONFIG_PATH} (or the old ${EXAMPLE_PATH})`);
    const { config, errors, warnings } = parseRepoConfigText(fs.readFileSync(path.join(root, pick.path), "utf8"), pick.path, pick.legacy);
    if (!config || errors.length) throw new Error(errors.join("; ") || `invalid ${pick.path}`);
    return withWarnings({ ...config, root }, [...pick.warnings, ...warnings.map((w) => `${pick.path}: ${w}`)]);
  }
}

// `kit` is { packageRoot, version } of the installed CLI. `rootFor(upstream)` gives the directory gh runs in: the
// repository root, or (with --upstream, which needs no local repository) the current directory outside one.
export function runRequestCli({ sub, rootFor, kit, flag, option, options, positional, fail, makeGh, repoSlug, log, warn = (m) => process.stderr.write(`${m}\n`), cwd = process.cwd(), env = process.env }) {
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
      repo = kitRepo(readPackage(kit.packageRoot), env);
      config = loadUpstreamConfig(runner(), repo, root);
    } else {
      config = loadRequestConfig(root, env);
      repo = sub === "check" ? undefined : repoSlug(config.root);
    }
  } catch (e) {
    fail(`apm-flow request ${sub}: ${e.message}`);
  }
  // A config warning never stops the request and never reaches stdout (--json stays one JSON document).
  for (const w of new Set((config.v2?.warnings ?? []).filter((x) => / renamed to /.test(x)))) warn(`apm-flow request ${sub}: config warning: ${w}`);
  const jsonOut = flag("--json");
  const filePath = option("--file", "");
  const readJsonFile = (p) => {
    if (!p) return {};
    try {
      const text = p === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(cwd, p), "utf8");
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
      return parsed;
    } catch (e) {
      const hint = e instanceof SyntaxError ? " (a Markdown body goes in --body-file)" : "";
      fail(`apm-flow request ${sub}: cannot read --file ${p}: ${e.message}${hint}`);
    }
  };
  // The text of --body-file (a path, or - for stdin), or undefined; --body-file replaces the body of the draft.
  const bodyFile = option("--body-file", "");
  if (bodyFile && sub !== "verify") {
    if (option("--body", undefined) !== undefined) fail(`apm-flow request ${sub}: --body and --body-file cannot be used together`);
    if (bodyFile === "-" && filePath === "-") fail(`apm-flow request ${sub}: --file - and --body-file - both read stdin; only one can`);
  }
  const readBodyFile = () => {
    if (!bodyFile) return option("--body", undefined);
    try {
      return bodyFile === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(path.resolve(cwd, bodyFile), "utf8");
    } catch (e) {
      fail(`apm-flow request ${sub}: cannot read --body-file ${bodyFile}: ${e.message}`);
    }
  };
  // The environment lines of --upstream: versions only, left out with --no-env.
  const withEnv = (draft) => (upstream && !flag("--no-env") ? { ...draft, body: withEnvironment(draft.body, environment(kit.version)) } : draft);
  if (sub === "file") {
    const base = readJsonFile(filePath);
    const title = option("--title", undefined);
    const body = readBodyFile();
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
    return result.ok ? 0 : 1;
  }
  if (sub === "check") {
    const base = readJsonFile(filePath);
    const title = option("--title", undefined);
    const body = readBodyFile();
    const type = option("--type", undefined);
    const state = option("--state", undefined);
    const draft = mergeDraft(base, { title, body, type, state, labels: options("--label") });
    const target = duplicateTitleModeOf(config) === "off"
      ? {}
      : optionalCheckTarget({ upstream, repo, config, root, makeGh, repoSlug });
    const result = checkRequest(withEnv(draft), config, target);
    log(jsonOut ? JSON.stringify(result, null, 2) : formatCheck(result));
    return result.ok ? 0 : 1;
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
    return result.ok ? 0 : 1;
  }
  fail("apm-flow request: use 'request check', 'request verify <n>' or 'request file'");
}
