// Review planning: split a change into review slices by domain and assign each a provider and its review tool.
// The parallel review step of apm-polish-pr runs one independent reviewer per slice. The verifier stays separate
// and always looks at the whole diff.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { effortForRole, modelForRole } from "./protocol.mjs";
import { withSettings } from "./agysettings.mjs";
import { expandCommand, resolveProvider } from "./providers.mjs";

// Order matters: a file belongs to the first domain whose globs match. Tests follow their code (see testsFollow).
export const DEFAULT_DOMAINS = [
  { name: "frontend", paths: ["client/**", "frontend/**", "web/**", "ui/**", "public/**", "**/*.{tsx,jsx,vue,svelte,css,scss,html}"], focus: "UI states (loading, empty, error), accessibility, rendering cost, client/server contract" },
  { name: "backend", paths: ["server/**", "src/**", "lib/**", "api/**", "bin/**", "scripts/**", "workflow/lib/**", "**/*.{js,mjs,cjs,ts,py,go,rs,java,rb,sh}"], focus: "correctness, error handling, security at trust boundaries, data loss, concurrency, performance" },
  { name: "docs", paths: ["docs/**", "**/*.md", "**/*.{yml,yaml,json,toml}"], focus: "accuracy against the code, commands and links that work, config that parses" },
];
const TEST_RE = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[^/]+$/;

const matches = (file, globs) => globs.some((g) => path.matchesGlob(file, g));
const stem = (file) => path.basename(file).replace(/\.(test|spec)(?=\.)/, "").replace(/\.[^.]+$/, "");

// file -> domain name ("other" when nothing matches). A test goes to the domain of a changed file with the same stem.
export function assignDomains(files, domains) {
  const plain = new Map();
  for (const f of files.filter((f) => !TEST_RE.test(f))) plain.set(f, domains.find((d) => matches(f, d.paths))?.name ?? "other");
  const byStem = new Map([...plain].map(([f, d]) => [stem(f), d]));
  return new Map(files.map((f) => [f, plain.get(f) ?? byStem.get(stem(f)) ?? domains.find((d) => matches(f, d.paths))?.name ?? "other"]));
}

// Balanced split of one slice into k parts by directory (module); by file when there are fewer directories than parts.
export function splitByModule(files, k) {
  const dirs = new Map();
  for (const f of files) dirs.set(path.dirname(f), [...(dirs.get(path.dirname(f)) || []), f]);
  const units = dirs.size >= k ? [...dirs.values()] : files.map((f) => [f]);
  const bins = Array.from({ length: k }, () => []);
  for (const u of units.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]))) bins.sort((a, b) => a.length - b.length)[0].push(...u);
  return bins.filter((b) => b.length).map((b) => b.sort()).sort((a, b) => a[0].localeCompare(b[0]));
}

// Pure planning. Returns slices [{ domain, files, focus }] with at most maxReviewers entries.
export function planSlices(files, domains, maxReviewers) {
  if (!files.length) return [];
  const focusOf = new Map(domains.map((d) => [d.name, d.focus]));
  const assigned = assignDomains(files, domains);
  let slices = [];
  for (const [file, domain] of assigned) {
    const s = slices.find((x) => x.domain === domain) || slices[slices.push({ domain, files: [], focus: [focusOf.get(domain) || "correctness and tests"] }) - 1];
    s.files.push(file);
  }
  const merge = (a, b) => ({ domain: [...a.domain.split("+"), ...b.domain.split("+")].sort().join("+"), files: [...a.files, ...b.files], focus: [...a.focus, ...b.focus] });
  const bySize = () => slices.sort((a, b) => a.files.length - b.files.length || a.domain.localeCompare(b.domain));
  // A one-file domain is not worth its own reviewer when a larger slice can take it: fold it into the next smallest.
  while (slices.length > 1 && bySize()[0].files.length === 1 && slices.some((x) => x.files.length > 1)) slices = [merge(slices[0], slices[1]), ...slices.slice(2)];
  while (slices.length > maxReviewers) slices = [merge(bySize()[0], slices[1]), ...slices.slice(2)];
  // One domain touched: split it by module so the parallel reviewers still see different code.
  if (slices.length === 1 && maxReviewers > 1 && slices[0].files.length > 1) {
    const [only] = slices;
    const parts = splitByModule(only.files, Math.min(maxReviewers, only.files.length));
    slices = parts.map((files, i) => ({ domain: parts.length > 1 ? `${only.domain}-${i + 1}` : only.domain, files, focus: only.focus }));
  }
  return slices
    .map((s) => ({ ...s, files: [...s.files].sort(), focus: [...new Set(s.focus)].join("; ") }))
    .sort((a, b) => a.domain.localeCompare(b.domain));
}

// Providers that review, in assignment order: review.providers, else dispatch.roles.reviewer, else dispatch.providers,
// else the dispatch provider then any configured one.
export const reviewProviders = (config) => {
  if (config.review.providers.length) return config.review.providers;
  const role = config.dispatch?.roles?.reviewer;
  if (Array.isArray(role) && role.length) return role;
  if (typeof role === "string" && role) return [role];
  if (config.dispatch?.providers?.length) return config.dispatch.providers;
  return [...new Set([config.dispatch.provider, ...Object.keys(config.providers || {})])];
};

// How a slice is reviewed: in-session skill (preferred inside that provider) and a headless command for anyone else.
// settingsFor(provider) -> a settings file the headless command must load (agy's permission rules), or null.
export function reviewTool(config, providerName, vars, settingsFor = () => null) {
  const p = resolveProvider(config, providerName);
  const r = p.review || {};
  // The reviewer's model and effort reach a subagent and any review command with {model}/{effort}.
  const model = modelForRole(p, "reviewer");
  const effort = effortForRole(p, "reviewer");
  return { skill: r.skill || null, model, effort, command: r.command ? withSettings(expandCommand(r.command, { ...vars, model, effort }), () => settingsFor(p)) : null };
}

export function plan(config, files, { base, head = "HEAD", settingsFor } = {}) {
  const providers = reviewProviders(config);
  return planSlices(files, config.review.domains, config.review.maxReviewers).map((s, i) => {
    const provider = providers[i % providers.length];
    return { ...s, provider, ...reviewTool(config, provider, { base, head, files: s.files.join(" "), focus: s.focus }, settingsFor) };
  });
}

export function changedFiles(root, base, head = "HEAD") {
  return execFileSync("git", ["diff", "--name-only", `${base}...${head}`], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean);
}

export function defaultBase(root) {
  try {
    return execFileSync("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "origin/main";
  }
}

export function formatPlan(slices) {
  if (!slices.length) return "No changed files.";
  return slices
    .map((s, i) => `${i + 1}. ${s.domain} -> ${s.provider}\n   tool: ${s.skill ? `skill ${s.skill}` : ""}${s.skill && s.command ? " | " : ""}${s.command ? s.command.join(" ") : ""}${s.model ? `\n   model: ${s.model}` : ""}${s.effort ? `\n   effort: ${s.effort}` : ""}\n   focus: ${s.focus}\n   files: ${s.files.join(", ")}`)
    .join("\n");
}
