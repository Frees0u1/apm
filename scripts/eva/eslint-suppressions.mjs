// Eva ESLint suppressions collector: reads eslint-suppressions.json at a pinned git revision, checks each entry
// against the repository's ESLint flat config in isolation (no suppressions applied, no writes, no package installs),
// and emits delivery samples in the shared format (workflow/spec/report.md, "ESLint suppression samples").
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ESLint } from "eslint";
import { privateContent } from "../../server/github-privacy.mjs";
import { ignore } from "../../shared/ignore.mjs";
import { createBudget, resolveLimits } from "./budget.mjs";
import { SAMPLE_KIND, SAMPLE_VERSION, sampleId, validateSample } from "./sample.mjs";
import { REPO, SAFE_PATH, parseInstant } from "./snapshot.mjs";

export const DETECTOR_ID = "eslint-suppressions";
export const DETECTOR_VERSION = "0.1.0";
export const INPUT_KIND = "eslint.suppressions";
export const INPUT_VERSION = 1;
export const CLASSES = Object.freeze({
  ACTIVE: "active-violation",
  OBSOLETE: "obsolete-suppression",
});
export const REASONS = Object.freeze([
  "stale-revision",
  "rule-unavailable",
  "file-missing",
  "parse-error",
  "too-large",
  "bad-entry",
]);

const FULL_SHA = /^[0-9a-f]{40}$/;
const SYMBOL = /^[\w.$#:-]{1,100}$/;
// Valid ESLint rule IDs: `<rule>`, `<plugin>/<rule>`, `@<scope>/<rule>`, or `@<scope>/<plugin>/<rule>`.
// Disallowing `:`, `$`, `#`, whitespace, and `..` keeps the symbol encoding lossless and reversible.
const RULE_ID = /^(?:@[\w.-]+\/)?(?:[\w.-]+\/)*[\w.-]+$/;
const SCAN_LIMITS = ["maxBytes", "maxFileBytes", "maxRecords"];
const SUPPRESSIONS_FILE = "eslint-suppressions.json";
const CONFIG_PATHS = ["eslint.config.mjs", "eslint"];
const MISSING_RULE_DEF = /^Definition for rule ['"].*['"] was not found\.$/;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const posInt = (v) => Number.isSafeInteger(v) && v > 0;
const newCoverage = () => ({ files: 0, records: 0, bytes: 0, missing: 0, invalid: 0, truncated: 0, afterCutoff: 0, nulled: 0 });

export function isCanonicalSafePath(p) {
  return typeof p === "string" && SAFE_PATH.test(p) && p.split("/").every((s) => s !== "" && s !== ".");
}

// Encodes an ESLint rule ID into the sample `target.symbol` alphabet (`/` -> `:`, leading `@` -> `$`).
// Returns null when the rule ID is invalid or does not fit `SYMBOL`.
export function encodeRuleSymbol(ruleId) {
  if (typeof ruleId !== "string" || !RULE_ID.test(ruleId)) return null;
  if (ruleId.split("/").some((seg) => seg === "." || seg === ".." || seg === "@." || seg === "@..")) return null;
  const encoded = (ruleId.startsWith("@") ? `$${ruleId.slice(1)}` : ruleId).replaceAll("/", ":");
  return SYMBOL.test(encoded) ? encoded : null;
}

// Reverses `encodeRuleSymbol`. Returns null when `symbol` is not a valid encoded rule ID.
export function decodeRuleSymbol(symbol) {
  if (typeof symbol !== "string" || !SYMBOL.test(symbol)) return null;
  const decoded = (symbol.startsWith("$") ? `@${symbol.slice(1)}` : symbol).replaceAll(":", "/");
  return encodeRuleSymbol(decoded) === symbol ? decoded : null;
}

export function checkId(revision, filePath, ruleId) {
  const hash = crypto.createHash("sha256").update(JSON.stringify([revision, filePath, ruleId])).digest("hex").slice(0, 24);
  return `chk-${hash}`;
}

function runGit(root, args, { maxBuffer = 8 * 1024 * 1024 } = {}) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer,
  });
}

function resolveRevision(root, revision) {
  if (typeof revision !== "string" || !revision || revision.startsWith("-") || /\s/.test(revision)) return null;
  try {
    const out = runGit(root, ["rev-parse", "--verify", `${revision}^{commit}`]).trim();
    return FULL_SHA.test(out) ? out : null;
  } catch (err) {
    ignore("git rev-parse failed for revision", err);
    return null;
  }
}

// Returns true when the checkout's ESLint config (`eslint.config.mjs`, `eslint/**`) differs from `sha`
// (committed later, modified/deleted in the worktree, or untracked files under `eslint/**`).
function isConfigStale(root, sha) {
  try {
    runGit(root, ["diff", "--quiet", sha, "--", ...CONFIG_PATHS]);
  } catch (err) {
    ignore("git diff detected ESLint config drift or failed", err);
    return true;
  }
  try {
    const untracked = runGit(root, ["ls-files", "--others", "--exclude-standard", "--", ...CONFIG_PATHS]).trim();
    if (untracked.length > 0) return true;
  } catch (err) {
    ignore("git ls-files failed checking untracked ESLint config", err);
    return true;
  }
  return false;
}

// Returns true when the checkout differs from `sha` anywhere (committed later, modified/deleted, or untracked).
// Type-aware ESLint rules (`projectService` / `project`) resolve imports and tsconfig from the working tree.
function isCheckoutStale(root, sha) {
  try {
    runGit(root, ["diff", "--quiet", sha]);
  } catch (err) {
    ignore("git diff detected working tree drift from pinned revision or failed", err);
    return true;
  }
  try {
    const untracked = runGit(root, ["ls-files", "--others", "--exclude-standard"]).trim();
    if (untracked.length > 0) return true;
  } catch (err) {
    ignore("git ls-files failed checking untracked files", err);
    return true;
  }
  return false;
}

function usesTypeAwareParser(config) {
  const parserOptions = config?.languageOptions?.parserOptions;
  if (!isObject(parserOptions)) return false;
  return Boolean(parserOptions.projectService || parserOptions.project);
}

function readGitBlob(root, sha, filePath, maxFileBytes) {
  const spec = `${sha}:${filePath}`;
  let type;
  try {
    type = runGit(root, ["cat-file", "-t", spec]).trim();
  } catch (err) {
    ignore("git cat-file -t failed for blob", err);
    return { ok: false, reason: "file-missing" };
  }
  if (type !== "blob") return { ok: false, reason: "file-missing" };

  let size;
  try {
    size = Number(runGit(root, ["cat-file", "-s", spec]).trim());
  } catch (err) {
    ignore("git cat-file -s failed for blob", err);
    return { ok: false, reason: "file-missing" };
  }
  if (!Number.isSafeInteger(size) || size < 0) return { ok: false, reason: "file-missing" };
  if (size > maxFileBytes) return { ok: false, reason: "too-large", size };

  try {
    const text = runGit(root, ["cat-file", "-p", spec], { maxBuffer: Math.max(1024 * 1024, maxFileBytes + 65_536) });
    return { ok: true, text, size };
  } catch (err) {
    ignore("git cat-file -p failed for blob", err);
    return { ok: false, reason: "file-missing" };
  }
}

function isRuleConfigured(config, ruleId) {
  if (!isObject(config) || !isObject(config.rules)) return false;
  const entry = config.rules[ruleId];
  if (entry == null) return false;
  const severity = Array.isArray(entry) ? entry[0] : entry;
  if (severity !== 1 && severity !== 2 && severity !== "warn" && severity !== "error") return false;
  const slash = ruleId.lastIndexOf("/");
  if (slash > 0 && isObject(config.plugins)) {
    const pluginName = ruleId.slice(0, slash);
    const ruleName = ruleId.slice(slash + 1);
    const plugin = config.plugins[pluginName];
    if (!isObject(plugin) || !isObject(plugin.rules) || !(ruleName in plugin.rules)) return false;
  }
  return true;
}

function sanitizePath(p, privacyOptions) {
  return isCanonicalSafePath(p) && privateContent(p, privacyOptions).length === 0 ? p : null;
}

function sanitizeRule(r, privacyOptions) {
  return encodeRuleSymbol(r) != null && privateContent(r, privacyOptions).length === 0 ? r : null;
}

function resolveObservedAt(now) {
  if (now == null) return new Date().toISOString();
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) throw new Error("now must be a valid instant");
    return new Date(ms).toISOString();
  }
  const ms = parseInstant(now);
  if (ms == null) throw new Error("now must be a valid ISO instant with a time zone or epoch milliseconds");
  return new Date(ms).toISOString();
}

function buildSample({ repository, cls, filePath, symbol, line, check, observedAt, sha, privacyOptions }) {
  const target = { path: filePath, symbol };
  if (posInt(line)) target.line = line;
  const rec = {
    v: `${SAMPLE_VERSION.major}.${SAMPLE_VERSION.minor}`,
    kind: SAMPLE_KIND,
    source: DETECTOR_ID,
    domain: "unknown",
    size: "unknown",
    repository,
    detector: { id: DETECTOR_ID, version: DETECTOR_VERSION },
    class: cls,
    target,
    evidence: [check],
    observation: { at: observedAt, revision: sha },
    input: { kind: INPUT_KIND, v: INPUT_VERSION },
  };
  rec.id = sampleId(rec);
  return validateSample(rec, privacyOptions);
}

// Scans `eslint-suppressions.json` at a pinned git revision in `root`.
// Returns `{ detector, revision, samples, failed, counts: { active, obsolete, failed }, coverage }`.
export async function scanSuppressions({
  root = process.cwd(),
  revision = "HEAD",
  repository,
  now,
  limits = {},
  signal = null,
  coverage = null,
  take = null,
  privacyOptions,
} = {}) {
  if (typeof repository !== "string" || !REPO.test(repository)) {
    throw new Error("repository must be a valid owner/name");
  }
  const observedAt = resolveObservedAt(now);
  const absRoot = path.resolve(root);
  const lim = resolveLimits(limits, SCAN_LIMITS);
  const cov = coverage ?? newCoverage();
  const localBudget = take ? null : createBudget(lim);
  const takeOne = take ?? (() => localBudget.take(cov));

  const detector = { id: DETECTOR_ID, version: DETECTOR_VERSION };
  const samples = [];
  const failed = [];
  const counts = { active: 0, obsolete: 0, failed: 0 };

  const recordFailed = (check, filePath, ruleId, reason) => {
    failed.push({ check, path: filePath, rule: ruleId, reason });
    counts.failed++;
  };

  const sha = resolveRevision(absRoot, revision);
  if (!sha) {
    recordFailed(checkId(String(revision ?? ""), SUPPRESSIONS_FILE, "stale-revision"), SUPPRESSIONS_FILE, null, "stale-revision");
    return { detector, revision: null, samples, failed, counts, coverage: cov };
  }

  const supBlob = readGitBlob(absRoot, sha, SUPPRESSIONS_FILE, lim.maxFileBytes);
  if (!supBlob.ok) {
    if (supBlob.reason === "file-missing") cov.missing++;
    else if (supBlob.reason === "too-large") cov.truncated++;
    recordFailed(checkId(sha, SUPPRESSIONS_FILE, supBlob.reason), SUPPRESSIONS_FILE, null, supBlob.reason);
    return { detector, revision: sha, samples, failed, counts, coverage: cov };
  }
  if (supBlob.size > lim.maxBytes) {
    cov.truncated++;
    recordFailed(checkId(sha, SUPPRESSIONS_FILE, "too-large"), SUPPRESSIONS_FILE, null, "too-large");
    return { detector, revision: sha, samples, failed, counts, coverage: cov };
  }
  let bytesRead = supBlob.size;
  cov.files++;
  cov.bytes += supBlob.size;

  let parsed;
  try {
    parsed = JSON.parse(supBlob.text);
  } catch (err) {
    ignore("invalid JSON in eslint-suppressions.json", err);
    cov.invalid++;
    recordFailed(checkId(sha, SUPPRESSIONS_FILE, "bad-entry"), SUPPRESSIONS_FILE, null, "bad-entry");
    return { detector, revision: sha, samples, failed, counts, coverage: cov };
  }
  if (!isObject(parsed)) {
    cov.invalid++;
    recordFailed(checkId(sha, SUPPRESSIONS_FILE, "bad-entry"), SUPPRESSIONS_FILE, null, "bad-entry");
    return { detector, revision: sha, samples, failed, counts, coverage: cov };
  }

  // Flatten entries in deterministic (path, rule) order.
  const entries = [];
  for (const rawPath of Object.keys(parsed).sort()) {
    const rulesObj = parsed[rawPath];
    if (!isObject(rulesObj)) {
      entries.push({ rawPath, rawRule: null, entryVal: null, badShape: true });
      continue;
    }
    for (const rawRule of Object.keys(rulesObj).sort()) {
      entries.push({ rawPath, rawRule, entryVal: rulesObj[rawRule], badShape: false });
    }
  }

  if (entries.length === 0) {
    return { detector, revision: sha, samples, failed, counts, coverage: cov };
  }

  const stale = isConfigStale(absRoot, sha);
  const configFile = path.join(absRoot, "eslint.config.mjs");
  const hasConfigFile = !stale && fs.existsSync(configFile);
  const eslint = hasConfigFile ? new ESLint({ cwd: absRoot, overrideConfigFile: configFile, fix: false, cache: false }) : null;

  // Per-file cache within this scan so a file with multiple suppressed rules is read and linted once.
  const fileCache = new Map();
  let checkoutStale = null;

  async function inspectFile(filePath) {
    if (fileCache.has(filePath)) return fileCache.get(filePath);

    const blob = readGitBlob(absRoot, sha, filePath, lim.maxFileBytes);
    if (!blob.ok) {
      if (blob.reason === "file-missing") cov.missing++;
      const res = { ok: false, reason: blob.reason };
      fileCache.set(filePath, res);
      return res;
    }
    if (bytesRead + blob.size > lim.maxBytes) {
      return { ok: false, budgetExceeded: true };
    }
    bytesRead += blob.size;
    cov.files++;
    cov.bytes += blob.size;

    if (!eslint) {
      const res = { ok: false, reason: "rule-unavailable" };
      fileCache.set(filePath, res);
      return res;
    }

    const absFile = path.join(absRoot, filePath);
    let config;
    try {
      config = await eslint.calculateConfigForFile(absFile);
    } catch (err) {
      ignore("ESLint calculateConfigForFile failed", err);
      const res = { ok: false, reason: "rule-unavailable" };
      fileCache.set(filePath, res);
      return res;
    }

    if (!config) {
      const res = { ok: true, config: null, messages: [], fatal: false };
      fileCache.set(filePath, res);
      return res;
    }

    if (usesTypeAwareParser(config)) {
      if (checkoutStale === null) checkoutStale = isCheckoutStale(absRoot, sha);
      if (checkoutStale) {
        const res = { ok: false, reason: "stale-revision" };
        fileCache.set(filePath, res);
        return res;
      }
    }

    let lintResults;
    try {
      lintResults = await eslint.lintText(blob.text, { filePath: absFile });
    } catch (err) {
      ignore("ESLint lintText failed", err);
      const res = { ok: false, reason: "parse-error" };
      fileCache.set(filePath, res);
      return res;
    }

    const messages = lintResults[0]?.messages ?? [];
    const fatal = messages.some((m) => m.fatal);
    const res = { ok: true, config, messages, fatal };
    fileCache.set(filePath, res);
    return res;
  }

  for (let i = 0; i < entries.length; i++) {
    if (signal?.aborted) {
      cov.truncated += entries.length - i;
      break;
    }
    if (!takeOne()) {
      // `takeOne()` already incremented `cov.truncated` for entry `i`.
      cov.truncated += entries.length - 1 - i;
      break;
    }

    const { rawPath, rawRule, entryVal, badShape } = entries[i];
    const check = checkId(sha, String(rawPath ?? ""), String(rawRule ?? ""));
    const safePath = sanitizePath(rawPath, privacyOptions);
    const safeRule = sanitizeRule(rawRule, privacyOptions);

    if (stale) {
      recordFailed(check, safePath, safeRule, "stale-revision");
      continue;
    }

    if (badShape || !safePath || !safeRule || !isObject(entryVal) || !posInt(entryVal.count)) {
      cov.invalid++;
      recordFailed(check, safePath, safeRule, "bad-entry");
      continue;
    }

    const symbol = encodeRuleSymbol(safeRule);
    const fileInfo = await inspectFile(safePath);
    if (fileInfo.budgetExceeded) {
      cov.truncated += entries.length - i;
      break;
    }
    if (!fileInfo.ok) {
      recordFailed(check, safePath, safeRule, fileInfo.reason);
      continue;
    }

    if (fileInfo.fatal) {
      recordFailed(check, safePath, safeRule, "parse-error");
      continue;
    }

    if (!isRuleConfigured(fileInfo.config, safeRule)) {
      recordFailed(check, safePath, safeRule, "rule-unavailable");
      continue;
    }

    const matching = fileInfo.messages.filter((m) => m.ruleId === safeRule);
    if (matching.some((m) => MISSING_RULE_DEF.test(m.message))) {
      recordFailed(check, safePath, safeRule, "rule-unavailable");
      continue;
    }

    const cls = matching.length > 0 ? CLASSES.ACTIVE : CLASSES.OBSOLETE;
    const line = matching.length > 0 ? matching[0].line : null;
    const validated = buildSample({
      repository,
      cls,
      filePath: safePath,
      symbol,
      line,
      check,
      observedAt,
      sha,
      privacyOptions,
    });
    if (!validated.ok) {
      cov.invalid++;
      recordFailed(check, safePath, safeRule, "bad-entry");
      continue;
    }

    samples.push(validated.sample);
    if (cls === CLASSES.ACTIVE) counts.active++;
    else counts.obsolete++;
  }

  return { detector, revision: sha, samples, failed, counts, coverage: cov };
}

export function createCollector({ root = process.cwd(), revision = "HEAD", repository, now, limits = {}, privacyOptions } = {}) {
  return {
    id: DETECTOR_ID,
    version: DETECTOR_VERSION,
    async run(ctx) {
      return scanSuppressions({
        root,
        revision,
        repository,
        now,
        limits,
        privacyOptions,
        signal: ctx.signal,
        coverage: ctx.coverage,
        take: ctx.take,
      });
    },
  };
}
