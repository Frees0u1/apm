// Read-only CLI support for `apm-flow request check` and `apm-flow request verify <n>`.
// Uses shared/intake.mjs for validation and discrepancy comparison; injectable gh and config for fixture tests.
import fs from "node:fs";
import path from "node:path";
import { validateIntakeDraft, verifyIntakeIssue } from "../../shared/intake.mjs";
import { EXAMPLE_PATH, loadConfig, parseConfig } from "./config.mjs";

const DEFAULT_DEPENDS_PATTERN = "Depends on #(\\d+)";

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

export function runRequestCli({ sub, root, flag, option, options, positional, fail, makeGh, repoSlug, log }) {
  const config = loadRequestConfig(root);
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
  if (sub === "check") {
    const base = readJsonFile(filePath);
    const title = option("--title", undefined);
    const body = option("--body", undefined);
    const type = option("--type", undefined);
    const state = option("--state", undefined);
    const cliLabels = options("--label");
    const draft = {
      ...base,
      ...(title !== undefined ? { title } : {}),
      ...(body !== undefined ? { body } : {}),
      ...(type !== undefined ? { type } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(cliLabels.length ? { labels: [...(Array.isArray(base.labels) ? base.labels : []), ...cliLabels] } : {}),
    };
    const result = checkRequest(draft, config);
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
      result = verifyRequest(n, requested, { gh: makeGh(config.root), config, repo: repoSlug(config.root) });
    } catch (e) {
      fail(`apm-flow request verify: ${e.message}`);
    }
    log(jsonOut ? JSON.stringify(result, null, 2) : formatVerify(result));
    process.exitCode = result.ok ? 0 : 1;
    return;
  }
  fail("apm-flow request: use 'request check' or 'request verify <n>'");
}
