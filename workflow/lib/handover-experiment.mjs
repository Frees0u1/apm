import { createHash } from "node:crypto";
import { selfReviewSkill } from "./skill-names.mjs";

const VERSION = "handover-preflight-v2";
const LAYOUT_VERSION = "prompt-layout-v1";
const HANDOVER_SALT = "018b8a4d7615f3d8b51ec56a103dd20e";
const LAYOUT_SALT = "f7da2272989b2559d0df6baef81354c5";
const RULES_VERSION = "handover-rules-v1";
const RULES_SALT = "c426a156a9465ced3b4ce3ad9a7c388f";
const RULES_ARMS = ["control", "treatment"];
const FOLLOW_UP_HOURS = 48;
const FOLLOW_UP_MS = FOLLOW_UP_HOURS * 36e5;

// The advisory preflight the preflight arm adds to an implementer prompt. Lives here so the version hash covers it.
// `skills` (config `skillPreflight`) adds the skill pre-check. `selfReview` adds the Self-review checks: the
// selected skill run and the remerge-diff result of a merge in the range (workflow/spec/merge.md section 2).
export const PREFLIGHT_LINES = (reviewerFindings, { skills = false, selfReview = true, skill = selfReviewSkill() } = {}) => [
  "",
  "Before reporting `awaiting-approval`, run this advisory preflight on the PR you are handing over:",
  "- Run `apm-flow artifacts <pr>` and `apm-flow corrections <pr>` separately. Fix reported omissions in this turn.",
  ...(reviewerFindings ? ["- Use the reviewer findings already read to check that each one has a row in the PR's Reviewer findings table. The corrections command can pass when the table is absent or empty."] : []),
  ...(selfReview ? [
    "- Match the PR's full head SHA to your handover report. Check the latest Self-review entry covers the range from the previous handover, or the whole PR on the first handover, and quotes the actual Must fix, Should fix and Nit verdict.",
    `- Confirm that \`${skill}\` ran on the range of the latest Self-review entry, and that the entry names the tool, the range and the head. If it did not run, run it in this turn and record the entry.`,
    "- When the Self-review range holds a merge commit, check that the entry records the `git show --remerge-diff <merge commit>` result for that merge (`<kit>/workflow/spec/merge.md`, section 2; `apm-flow version --root` prints `<kit>`).",
  ] : ["- Match the PR's full head SHA to your handover report."]),
  "- Check the required local check commands, results and tested commit SHAs in the PR body against the final handover head. Fix missing or stale evidence before handing over.",
  ...(skills ? [selfReview
    ? "- Run `apm-flow skills check <pr>` and state its required, loaded and missing result in the latest Self-review entry. Load a missing skill and redo the affected work in this turn, or give the reason it could not load."
    : "- Run `apm-flow skills check <pr>` and state its required, loaded and missing result in your handover details. Load a missing skill and redo the affected work in this turn, or give the reason it could not load."] : []),
  "- If a preflight check cannot run, briefly describe the failure in your handover details and follow the usual handover rules. The verifier still makes the verdict.",
];

const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
// What a run record keeps of the engine and prompt version: the commit, the kit version and three hashes of text that
// holds no task content (the role prompt of a placeholder job, its layout without the preflight, and the preflight).
// `rules` is the hash of the handover rules text. The caller passes it only when handoverRulesExperiment is on, so a
// run record of a repository with the key off gets no extra field.
export const experimentVersion = ({ commit, version, template, layout, skillPreflight = false, selfReview = true, skill = selfReviewSkill(), rules = null }) => ({
  commit: commit ?? null, version: version ?? null, template, layout,
  preflight: sha(JSON.stringify([PREFLIGHT_LINES(false, { skills: skillPreflight, selfReview, skill }), PREFLIGHT_LINES(true, { skills: skillPreflight, selfReview, skill })])),
  ...(rules ? { rules } : {}),
});
export const hashText = sha;

// Minimum mature issues in each of the four cells. See "Sample size and stopping" in workflow/spec/context-experiment.md.
export const MATURE_TARGET_PER_CELL = 22;
const ARMS = ["control", "preflight"];
const LAYOUT_ARMS = ["control", "stable-prefix"];
const CELLS = ARMS.flatMap((handover) => LAYOUT_ARMS.map((layout) => `${handover} / ${layout}`));
const time = (run) => Date.parse(run.times?.started);
const empty = () => ({
  enrolled: 0, pending: 0, mature: 0, mixed: 0, merged: 0, turns: 0, revise: 0,
  handoverRevises: 0, handoverRevisesSq: 0, firstPass: 0, firstVerdicts: 0, mergeHours: 0, completeCostPrs: 0, completeCostUsd: 0,
  measuredCacheTurns: 0, firstWriteTokens: 0, firstReadTokens: 0,
  measuredFollowupCacheTurns: 0, followupWriteTokens: 0, followupReadTokens: 0,
  samples: { initial: bandLists(), followup: bandLists(), initialSession: bandLists(SESSION_BANDS), followupSession: bandLists(SESSION_BANDS) },
  versions: Object.fromEntries(VERSION_KEYS.map((key) => [key, new Set()])),
});
// Run records without experimentVersion count as "unknown" and never raise a warning.
const VERSION_KEYS = ["commit", "template", "layout", "preflight"];
const addVersions = (group, runs) => {
  for (const r of runs) for (const key of VERSION_KEYS) group.versions[key].add(r.experimentVersion?.[key] ?? "unknown");
};
const versionLists = (versions) => Object.fromEntries(VERSION_KEYS.map((key) => [`${key}s`, [...versions[key]].sort()]));
const known = (list) => list.filter((v) => v !== "unknown");
const BANDS = ["<1h", ">=1h", "unknown"];
const SESSION_BANDS = ["<5m", "5m-1h", ">=1h", "none"];
function bandLists(bands = BANDS) {
  return Object.fromEntries(bands.map((band) => [band, { writes: [], reads: [] }]));
}
// Same rules as the gap groups in scripts/context-experiment.mjs.
const bandOf = (gap) => !Number.isFinite(gap) || gap < 0 ? "unknown" : gap < 3600 ? "<1h" : ">=1h";
// Analysis stratum only: time since another session last sent a request. It does not predict a cache hit.
const sessionBandOf = (s) => !Number.isFinite(s) || s < 0 ? "none" : s < 300 ? "<5m" : s < 3600 ? "5m-1h" : ">=1h";
const ratio = (n, d) => d ? n / d : null;
const mean = (xs) => xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : null;
// Sample standard deviation from a sum and a sum of squares; needs two issues.
const sampleSd = (sum, sumSq, n) => n < 2 ? null : Math.sqrt(Math.max(0, (sumSq - sum * sum / n) / (n - 1)));
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
};
const addSample = (lists, u, band = bandOf(u.gapSeconds)) => {
  lists[band].writes.push(u.firstWrite);
  lists[band].reads.push(u.firstRead);
};
const bandSummary = (lists, bands = BANDS) => Object.fromEntries(bands.map((band) => {
  const { writes, reads } = lists[band];
  return [band, {
    turns: writes.length, meanWrite: mean(writes), medianWrite: median(writes),
    meanRead: mean(reads), medianRead: median(reads),
  }];
}));
const allOf = (lists, key) => BANDS.flatMap((band) => lists[band][key]);

const armIndex = (salt, repo, issue) =>
  createHash("sha256").update(JSON.stringify([salt, repo, issue])).digest()[0] % 2;
const verifierRuns = (events) => events.filter((e) => e.source === "verifier" && /^revise:[\w.:-]+$/.test(e.key))
  .map((e) => e.key.slice("revise:".length));

export function handoverAssignment(repo, issue, events = []) {
  return {
    version: VERSION,
    arm: ARMS[armIndex(HANDOVER_SALT, repo, issue)],
    verifierRuns: verifierRuns(events),
  };
}

export function layoutAssignment(repo, issue, events = []) {
  return { version: LAYOUT_VERSION, arm: LAYOUT_ARMS[armIndex(LAYOUT_SALT, repo, issue)], verifierRuns: verifierRuns(events) };
}

// One slug form for the engine and for `apm-flow corrections`: an owner/name pair in lower case. A URL, a `.git`
// suffix or a different case gives the same arm.
export const normalizeRepo = (repo) => String(repo ?? "").trim().replace(/^(?:https?:\/\/|ssh:\/\/|git@)?(?:[^/:@]+@)?(?:github\.com[/:])/i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "").toLowerCase();

export function rulesAssignment(repo, issue) {
  return { version: RULES_VERSION, arm: RULES_ARMS[armIndex(RULES_SALT, normalizeRepo(repo), Number(issue))] };
}

// Whether the implementer prompt carries the handover rules. With the key off, or without an issue, it always does.
export const rulesIncluded = (config, repo, issue) =>
  config?.handoverRulesExperiment !== true || !issue || rulesAssignment(repo, issue).arm !== "control";

// The issue a PR is for: its branch `<branchPrefix><n>` or the same name with `/` as `-` (the two names the engine
// accepts for an issue worktree, engine/worktrees.mjs), else the `Closes #<n>` line of the PR body. null when none.
export function issueOfPr(prefix, branch, body = "") {
  const name = String(branch ?? "");
  for (const p of [prefix, String(prefix).replaceAll("/", "-")]) {
    const n = p && name.startsWith(p) ? name.slice(p.length) : "";
    if (/^\d+$/.test(n)) return Number(n);
  }
  const closes = String(body ?? "").match(/^\s*Closes\s+#(\d+)\s*$/im);
  return closes ? Number(closes[1]) : null;
}

// Whether `apm-flow corrections` checks test evidence for the PR. Only a control-arm issue skips it. A PR whose issue
// cannot be found keeps the check on.
export function evidenceRequired(config, repo, branch, body = "") {
  if (config?.handoverRulesExperiment !== true) return true;
  const issue = issueOfPr(String(config.branchPrefix ?? ""), branch, body);
  return issue === null || rulesAssignment(repo, issue).arm !== "control";
}

const armOf = (assignment, version, arms) =>
  assignment?.version === version && arms.includes(assignment.arm) ? assignment.arm : null;
const handoverArm = (r) => armOf(r.handoverExperiment, VERSION, ARMS);
const layoutArm = (r) => armOf(r.promptLayoutExperiment, LAYOUT_VERSION, LAYOUT_ARMS);
const groupFor = (arms) => Object.fromEntries(arms.map((arm) => [arm, empty()]));
const emptyGroups = () => ({ arms: groupFor(ARMS), layoutArms: groupFor(LAYOUT_ARMS), cells: groupFor(CELLS) });
const counters = (groups, handover, layout) =>
  [groups.arms[handover], groups.layoutArms[layout], groups.cells[`${handover} / ${layout}`]].filter(Boolean);

const summarize = (group) => Object.fromEntries(Object.entries(group).map(([arm, { samples, versions, ...a }]) => [arm, {
  ...a,
  versions: versionLists(versions),
  initialCacheBands: bandSummary(samples.initial),
  followupCacheBands: bandSummary(samples.followup),
  initialSessionBands: bandSummary(samples.initialSession, SESSION_BANDS),
  followupSessionBands: bandSummary(samples.followupSession, SESSION_BANDS),
  medianFirstWriteTokens: median(allOf(samples.initial, "writes")),
  medianFirstReadTokens: median(allOf(samples.initial, "reads")),
  medianFollowupWriteTokens: median(allOf(samples.followup, "writes")),
  medianFollowupReadTokens: median(allOf(samples.followup, "reads")),
  revisePerIssue: ratio(a.revise, a.mature),
  handoverRevisesSd: sampleSd(a.handoverRevises, a.handoverRevisesSq, a.mature),
  handoverRevisesPerIssue: ratio(a.handoverRevises, a.mature),
  mergeRate: ratio(a.merged, a.mature),
  firstPassRate: ratio(a.firstPass, a.firstVerdicts),
  hoursToMerge: ratio(a.mergeHours, a.merged),
  implementerUsdPerMergedPr: ratio(a.completeCostUsd, a.completeCostPrs),
  meanFirstWriteTokens: ratio(a.firstWriteTokens, a.measuredCacheTurns),
  meanFirstReadTokens: ratio(a.firstReadTokens, a.measuredCacheTurns),
  meanFollowupWriteTokens: ratio(a.followupWriteTokens, a.measuredFollowupCacheTurns),
  meanFollowupReadTokens: ratio(a.followupReadTokens, a.measuredFollowupCacheTurns),
}]));

const effectMetrics = ["handoverRevisesPerIssue", "meanFirstWriteTokens", "meanFirstReadTokens",
  "implementerUsdPerMergedPr", "firstPassRate", "mergeRate", "hoursToMerge"];

function summarizeGroups(groups) {
  const cells = summarize(groups.cells);
  const effects = Object.fromEntries(effectMetrics.map((metric) => {
    const [a, b, c, d] = CELLS.map((cell) => cells[cell][metric]);
    const complete = [a, b, c, d].every(Number.isFinite);
    return [metric, {
      preflight: complete ? ((c - a) + (d - b)) / 2 : null,
      stablePrefix: complete ? ((b - a) + (d - c)) / 2 : null,
      interaction: complete ? (d - c) - (b - a) : null,
    }];
  }));
  return { arms: summarize(groups.arms), layoutArms: summarize(groups.layoutArms), cells, effects };
}

const targetStatus = (groups) => {
  const cells = Object.fromEntries(CELLS.map((cell) => [cell, groups.cells[cell].mature]));
  return {
    perCell: MATURE_TARGET_PER_CELL, cells,
    reached: Object.values(cells).every((n) => n >= MATURE_TARGET_PER_CELL),
  };
};

// An approximation from the verifier's summary. The inbox can mix verifier feedback with other work.
const handoverFinding = /\b(self-review|ponytail|must\/should\/nit|screenshots?|state[- ]chart|engine[- ]trace|local[- ]tests?|local checks?|test record|corrections table|check column)\b/i;

export function handoverReport(runs, mergedEvents, usageRows, { since = 0, now = Date.now() } = {}) {
  const issues = new Map();
  const verifiersByPr = new Map();
  const merges = new Map();
  const verdicts = new Map();
  for (const r of runs) {
    if (r.role === "verifier") {
      verdicts.set(r.run, r.result);
      if (r.ref?.pr && !r.ref.issue) {
        if (!verifiersByPr.has(r.ref.pr)) verifiersByPr.set(r.ref.pr, []);
        verifiersByPr.get(r.ref.pr).push(r);
      }
    }
    if (!r.ref?.issue || !(time(r) <= now)) continue;
    if (!issues.has(r.ref.issue)) issues.set(r.ref.issue, []);
    issues.get(r.ref.issue).push(r);
  }
  for (const e of mergedEvents) {
    const at = Date.parse(e.at);
    if (e.issue && e.pr && at <= now && at < (merges.get(e.issue)?.at ?? Infinity)) {
      merges.set(e.issue, { pr: e.pr, at });
    }
  }
  const usage = new Map(usageRows.filter((r) => !r.excluded && Number.isFinite(r.usd)).map((r) => [r.run, r]));
  const groups = emptyGroups();
  const strata = new Map();
  for (const [issue, records] of issues) {
    records.sort((a, b) => time(a) - time(b));
    const impl = records.filter((r) => r.role === "implementer");
    const first = impl[0];
    if (first?.phase !== "implement" || !(time(first) >= since)) continue;
    const handover = handoverArm(first), layout = layoutArm(first);
    if (!handover && !layout) continue;
    const key = JSON.stringify([first.profile, first.provider, first.model, first.thinking]);
    if (!strata.has(key)) strata.set(key, emptyGroups());
    const totals = [...counters(groups, handover, layout), ...counters(strata.get(key), handover, layout)];
    const deadline = time(first) + FOLLOW_UP_MS;
    const merge = merges.get(issue);
    const merged = merge?.at >= time(first) && merge.at <= deadline;
    const end = merged ? merge.at : deadline;
    const eligible = impl.filter((r) => time(r) <= end);
    for (const counts of totals) {
      counts.enrolled++;
      // Versions come from the issue's own window and arms only: a later turn (a reopened issue) is not part of the study.
      addVersions(counts, eligible.filter((r) => handoverArm(r) === handover && layoutArm(r) === layout));
    }
    if (deadline > now) {
      for (const counts of totals) counts.pending++;
      continue;
    }
    if (eligible.some((r) => handoverArm(r) !== handover || layoutArm(r) !== layout)) {
      for (const counts of totals) counts.mixed++;
      continue;
    }
    const linked = eligible.find((r) => r.ref.pr || r.result?.pr);
    const pr = merged ? merge.pr : linked?.ref.pr ?? linked?.result.pr;
    const checks = [...records, ...(verifiersByPr.get(pr) ?? [])].sort((a, b) => time(a) - time(b));
    const firstVerdict = checks.find((r) => r.role === "verifier" && (!pr || r.ref.pr === pr) &&
      r.reconciliation?.status !== "mismatch" && time(r) >= time(first) &&
      Date.parse(r.times?.ended) <= end && ["pass", "fail"].includes(r.result?.status));
    const revise = eligible.filter((r) => r.phase === "revise");
    const handoverRevises = eligible.filter((r) => (r.handoverExperiment ?? r.promptLayoutExperiment).verifierRuns?.some((id) => {
      const verdict = verdicts.get(id);
      return verdict?.status === "fail" && handoverFinding.test(verdict.summary ?? "");
    }));
    const cacheUsage = (r) => {
      const u = usage.get(r.run);
      return Date.parse(r.times?.ended) <= end && Number.isFinite(u?.firstWrite) && Number.isFinite(u?.firstRead) ? u : null;
    };
    const initialCache = cacheUsage(first);
    const followupCache = eligible.slice(1).map(cacheUsage).filter(Boolean);
    const followupWrite = followupCache.reduce((sum, r) => sum + r.firstWrite, 0);
    const followupRead = followupCache.reduce((sum, r) => sum + r.firstRead, 0);
    for (const counts of totals) {
      counts.mature++;
      counts.turns += eligible.length;
      counts.revise += revise.length;
      counts.handoverRevises += handoverRevises.length;
      counts.handoverRevisesSq += handoverRevises.length ** 2;
      counts.firstVerdicts += Number(Boolean(firstVerdict));
      counts.firstPass += Number(firstVerdict?.result.status === "pass");
      counts.measuredCacheTurns += Number(Boolean(initialCache));
      counts.firstWriteTokens += initialCache?.firstWrite ?? 0;
      counts.firstReadTokens += initialCache?.firstRead ?? 0;
      counts.measuredFollowupCacheTurns += followupCache.length;
      counts.followupWriteTokens += followupWrite;
      counts.followupReadTokens += followupRead;
      if (initialCache) {
        addSample(counts.samples.initial, initialCache);
        addSample(counts.samples.initialSession, initialCache, sessionBandOf(initialCache.otherSessionSeconds));
      }
      for (const u of followupCache) {
        addSample(counts.samples.followup, u);
        addSample(counts.samples.followupSession, u, sessionBandOf(u.otherSessionSeconds));
      }
      if (!merged) continue;
      counts.merged++;
      counts.mergeHours += (merge.at - time(first)) / 36e5;
      if (eligible.every((r) => usage.has(r.run) && Date.parse(r.times?.ended) <= end)) {
        counts.completeCostPrs++;
        counts.completeCostUsd += eligible.reduce((sum, r) => sum + usage.get(r.run).usd, 0);
      }
    }
  }
  // The treatment text must not change during the study: the preflight text inside the preflight arm, the layout
  // inside each layout arm.
  const warnings = [];
  const drift = (label, key, set) => {
    const seen = known([...set].sort());
    if (seen.length > 1) warnings.push(`${label} changed during the study: ${seen.length} ${key} hashes (${seen.join(", ")})`);
  };
  drift("The preflight text in the preflight arm", "preflight", groups.arms.preflight.versions.preflight);
  for (const arm of LAYOUT_ARMS) drift(`The prompt layout in the ${arm} layout arm`, "layout", groups.layoutArms[arm].versions.layout);
  return {
    version: VERSION, layoutVersion: LAYOUT_VERSION, since: new Date(since).toISOString(),
    asOf: new Date(now).toISOString(), followUpHours: FOLLOW_UP_HOURS, target: targetStatus(groups), warnings, ...summarizeGroups(groups),
    strata: [...strata].map(([key, group]) => ({ configuration: JSON.parse(key), ...summarizeGroups(group) })),
  };
}

// Handover rules experiment. Spec: "Handover rules experiment" in workflow/spec/context-experiment.md.

// Mature issues needed in each arm (spec "Stop rule").
export const RULES_TARGET_PER_ARM = 83;
// Early adoption (spec "Early adoption"): days of study, mature issues in each arm, and the H1 z limit (confidence 99.7%).
export const RULES_EARLY_MIN_DAYS = 3;
export const RULES_EARLY_MIN_MATURE = 30;
export const RULES_EARLY_Z = -3;
const REVERT_WINDOW_MS = 7 * 864e5;
const BREACH_RISE = 0.2;

// The first match wins. The patterns read the verifier's `result.summary`, so the classes are an approximation.
const FAIL_CAUSES = [
  ["failed-before", /failed[- ]before|argue[ds]?[- ]from[- ](?:the[- ])?diff|\bold[- ]head\b|\bold[- ]gate\b|\bconfirmed[- ]cause\b/i],
  ["self-review", /self[- ]review|ponytail/i],
  ["final-head", /final[- ](?:handover[- ])?head|handover[- ]head/i],
  ["unmet-ac", /unmet[- ](?:ac\b|acceptance)|acceptance criteri\w+ (?:is |are )?(?:not met|unmet)|\bAC-\d+ (?:is |are )?(?:not met|unmet)/i],
  ["docs-drift", /docs?[- ]drift|drift (?:between|from|in) (?:the )?(?:docs?|spec)|(?:docs?|spec)[^.]{0,40}(?:out of step|out of date|stale|does not match|no longer)/i],
  ["deviations", /\bdeviations?\b/i],
  ["corrections", /\bcorrections?\b/i],
];
export const FAIL_CAUSE_NAMES = [...FAIL_CAUSES.map(([name]) => name), "other"];
export const failCause = (summary) => FAIL_CAUSES.find(([, re]) => re.test(String(summary ?? "")))?.[0] ?? "other";

const GUARDS = ["reverts", "findings", "decisions", "turns", "cost", "hours", "stalls", "blocked"];
const emptyRulesArm = () => ({
  enrolled: 0, pending: 0, mature: 0, mixed: 0, merged: 0, withPr: 0, pendingReverts: 0,
  fails: 0, failsSq: 0, firstPass: 0, firstVerdicts: 0,
  causes: Object.fromEntries(FAIL_CAUSE_NAMES.map((name) => [name, 0])),
  rules: new Set(),
  g: Object.fromEntries(GUARDS.map((k) => [k, { num: 0, den: 0 }])),
});
const rulesArmOf = (r) => armOf(r.handoverRulesExperiment, RULES_VERSION, RULES_ARMS);
const pushTo = (map, key, value) => map.set(key, [...(map.get(key) ?? []), value]);

function indexRuns(runs, now) {
  const ix = { issues: new Map(), verifiersByPr: new Map(), reviewersByPr: new Map() };
  for (const r of runs) {
    if (r.role === "verifier" && r.ref?.pr) pushTo(ix.verifiersByPr, r.ref.pr, r);
    if (r.role === "reviewer" && r.ref?.pr) pushTo(ix.reviewersByPr, r.ref.pr, r);
    if (r.ref?.issue && time(r) <= now) pushTo(ix.issues, r.ref.issue, r);
  }
  return ix;
}

// The first merge of each issue, and the stall events inside the window.
function indexEvents(events, { since, now }) {
  const ix = { merges: new Map(), stalls: [] };
  for (const e of events) {
    const at = Date.parse(e.at);
    if (e.kind === "stall" && at >= since && at <= now) ix.stalls.push(e);
    const earlier = at < (ix.merges.get(e.issue)?.at ?? Infinity);
    if (e.kind === "merged" && e.issue && e.pr && at <= now && earlier) ix.merges.set(e.issue, { pr: e.pr, sha: e.sha ?? null, at });
  }
  return ix;
}

// The window of one issue: from the first start to the merge, or 48 hours.
function issueWindow(records) {
  const impl = records.filter((r) => r.role === "implementer");
  const first = impl[0];
  return { records, impl, first, deadline: first ? time(first) + FOLLOW_UP_MS : null };
}

function addVerdicts(a, w, ctx) {
  const checks = new Map();
  for (const r of [...w.records, ...(w.pr ? ctx.verifiersByPr.get(w.pr) ?? [] : [])]) if (r.role === "verifier") checks.set(r.run, r);
  const done = [...checks.values()].filter((r) => r.reconciliation?.status !== "mismatch" && time(r) >= time(w.first) &&
    Date.parse(r.times?.ended) <= w.end && ["pass", "fail"].includes(r.result?.status)).sort((x, y) => time(x) - time(y));
  const failed = done.filter((r) => r.result.status === "fail");
  a.fails += failed.length;
  a.failsSq += failed.length ** 2;
  for (const r of failed) a.causes[failCause(r.result.summary)]++;
  if (done[0]) {
    a.firstVerdicts++;
    a.firstPass += Number(done[0].result.status === "pass");
  }
}

function addEffort(a, w, ctx) {
  const { issue, pr } = w;
  const mine = (x) => x.ref?.issue === issue || (pr && x.ref?.pr === pr);
  // Only what happens inside the issue's own window counts: from its first start to the merge, or 48 hours.
  const inWindow = (at) => Date.parse(at) >= time(w.first) && Date.parse(at) <= w.end;
  const blocked = w.records.some((r) => r.result?.status === "needs-user" && inWindow(r.times?.ended)) ||
    ctx.decisions.some((d) => mine(d) && inWindow(d.at) && d.key === `blocked:${issue}`);
  const add = (key, n) => { a.g[key].num += n; a.g[key].den++; };
  add("decisions", ctx.decisions.filter((d) => mine(d) && inWindow(d.at)).length);
  add("turns", w.eligible.length);
  add("stalls", Number(ctx.stalls.some((e) => (e.issue === issue || (pr && e.pr === pr)) && inWindow(e.at))));
  add("blocked", Number(blocked));
}

// A reviewer finding is open at merge when the reviewer had findings and no implementer turn started after it.
const findingsOpen = (w, reviews) => reviews.some((r) => (r.result?.findings?.length ?? 0) > 0 &&
  !w.impl.some((i) => time(i) > Date.parse(r.times?.ended) && time(i) <= w.merge.at));

const revertsMerge = (commits, merge) => commits.some((c) => {
  const at = Date.parse(c.at);
  if (!(at >= merge.at && at <= merge.at + REVERT_WINDOW_MS)) return false;
  return Boolean(merge.sha && String(c.body ?? "").includes(`This reverts commit ${merge.sha}`)) ||
    new RegExp(`^Revert ".*\\(#${merge.pr}\\)"`).test(String(c.subject ?? ""));
});

function addMerged(a, w, ctx) {
  a.merged++;
  a.g.hours.num += (w.merge.at - time(w.first)) / 36e5;
  a.g.hours.den++;
  if (w.eligible.every((r) => ctx.usage.has(r.run) && Date.parse(r.times?.ended) <= w.end)) {
    a.g.cost.num += w.eligible.reduce((sum, r) => sum + ctx.usage.get(r.run).usd, 0);
    a.g.cost.den++;
  }
  if (ctx.commits && w.merge.at + REVERT_WINDOW_MS <= ctx.now) {
    a.g.reverts.den++;
    a.g.reverts.num += Number(revertsMerge(ctx.commits, w.merge));
  } else a.pendingReverts++;
  const reviews = (ctx.reviewersByPr.get(w.merge.pr) ?? []).filter((r) => Date.parse(r.times?.ended) <= w.merge.at);
  if (!reviews.length) return;
  a.g.findings.den++;
  a.g.findings.num += Number(findingsOpen(w, reviews));
}

// The study window of an issue, or null when the first turn is not an enrolled implementation turn.
function openIssue(issue, records, ctx) {
  records.sort((x, y) => time(x) - time(y));
  const w = { issue, ...issueWindow(records) };
  if (w.first?.phase !== "implement" || !(time(w.first) >= ctx.since)) return null;
  w.arm = rulesArmOf(w.first);
  if (!w.arm) return null;
  const merge = ctx.merges.get(issue);
  const merged = merge?.at >= time(w.first) && merge.at <= w.deadline;
  w.merge = merged ? merge : null;
  w.end = merged ? merge.at : w.deadline;
  w.eligible = w.impl.filter((r) => time(r) <= w.end);
  const linked = w.eligible.find((r) => r.ref.pr || r.result?.pr);
  w.pr = merged ? merge.pr : linked?.ref.pr ?? linked?.result?.pr ?? null;
  return w;
}

function addIssue(arms, issue, records, ctx) {
  const w = openIssue(issue, records, ctx);
  if (!w) return;
  const a = arms[w.arm];
  a.enrolled++;
  ctx.firstStart = Math.min(ctx.firstStart, time(w.first));
  for (const r of w.eligible) if (rulesArmOf(r) === w.arm && r.experimentVersion?.rules) a.rules.add(r.experimentVersion.rules);
  if (w.deadline > ctx.now && !w.merge) return void a.pending++;
  if (w.eligible.some((r) => rulesArmOf(r) !== w.arm)) return void a.mixed++;
  a.mature++;
  a.withPr += Number(Boolean(w.pr));
  addVerdicts(a, w, ctx);
  addEffort(a, w, ctx);
  if (w.merge) addMerged(a, w, ctx);
}

const armSummary = ({ g, rules, failsSq, withPr, pendingReverts, ...a }) => ({
  ...a, pendingReverts, rulesHashes: [...rules].sort(),
  failsPerIssue: ratio(a.fails, a.mature), failsSd: sampleSd(a.fails, failsSq, a.mature),
  firstPassRate: ratio(a.firstPass, a.firstVerdicts),
});

// z of the verifier fails per mature issue, treatment against control. Null below two mature issues in an arm.
function h1Of(c, t) {
  const denominator = c.failsSd == null || t.failsSd == null ? 0 : Math.sqrt(t.failsSd ** 2 / t.mature + c.failsSd ** 2 / c.mature);
  const difference = c.failsPerIssue == null || t.failsPerIssue == null ? null : t.failsPerIssue - c.failsPerIssue;
  return { measure: "verifier fails per mature issue", difference, z: denominator > 0 ? difference / denominator : null };
}

// `any`: breaches when the treatment arm has one case. `rate`: breaches when the treatment rate is higher; a control arm
// with no data counts as 0. `rise`: breaches above a 20% rise; with no control data there is nothing to compare.
function breachOf(mode, control, treatment, treatmentNum) {
  if (mode === "any") return treatmentNum > 0;
  if (treatment == null) return false;
  if (mode === "rate") return treatment > (control ?? 0);
  if (control == null) return false;
  return control > 0 ? treatment / control - 1 > BREACH_RISE : treatment > 0;
}

const GUARD_MODES = { findings: "any", turns: "rise", cost: "rise", hours: "rise" };

function guardrailsOf(arms) {
  const entries = GUARDS.map((key) => {
    const cg = arms.control.g[key], tg = arms.treatment.g[key];
    const cm = ratio(cg.num, cg.den), tm = ratio(tg.num, tg.den);
    return [key, {
      control: { ...cg, rate: cm }, treatment: { ...tg, rate: tm },
      changePercent: cm && tm != null ? (tm / cm - 1) * 100 : null,
      breach: breachOf(GUARD_MODES[key] ?? "rate", cm, tm, tg.num),
    }];
  });
  return { ...Object.fromEntries(entries), falseBlock: { manual: true, treatment: { num: null, den: arms.treatment.withPr } } };
}

// Early adoption status. The study start is `since` when given, else the first start of the earliest enrolled issue.
// The guardrail condition is not decided here: the maintainer checks each breach by hand.
function earlyOf(summary, h1, { since, firstStart, now }) {
  const start = since > 0 ? since : firstStart;
  const days = Number.isFinite(start) ? (now - start) / 864e5 : null;
  const met = {
    days: days != null && days >= RULES_EARLY_MIN_DAYS,
    mature: RULES_ARMS.every((name) => summary[name].mature >= RULES_EARLY_MIN_MATURE),
    z: h1.z != null && h1.z < RULES_EARLY_Z,
  };
  return { minDays: RULES_EARLY_MIN_DAYS, minMature: RULES_EARLY_MIN_MATURE, zLimit: RULES_EARLY_Z, days, met, ready: met.days && met.mature && met.z };
}

// `commits`: [{sha, at, subject, body}] of the default branch, or null when git history is unavailable.
export function rulesReport(runs, { events = [], usage: usageRows = [], decisions = [], commits = null, since = 0, now = Date.now() } = {}) {
  const ctx = {
    ...indexRuns(runs, now), ...indexEvents(events, { since, now }), since, now, decisions, commits, firstStart: Infinity,
    usage: new Map(usageRows.filter((r) => !r.excluded && Number.isFinite(r.usd)).map((r) => [r.run, r])),
  };
  const arms = { control: emptyRulesArm(), treatment: emptyRulesArm() };
  for (const [issue, records] of ctx.issues) addIssue(arms, issue, records, ctx);
  const summary = { control: armSummary(arms.control), treatment: armSummary(arms.treatment) };
  const guardrails = guardrailsOf(arms);
  const warnings = [];
  const hashes = summary.treatment.rulesHashes;
  if (hashes.length > 1) warnings.push(`The handover rules text changed during the study: ${hashes.length} rules hashes in the treatment arm (${hashes.join(", ")})`);
  if (!commits) warnings.push("Git history was not available: the revert guardrail has no data");
  const h1 = h1Of(summary.control, summary.treatment);
  return {
    version: RULES_VERSION, since: new Date(since).toISOString(), asOf: new Date(now).toISOString(), followUpHours: FOLLOW_UP_HOURS,
    target: {
      perArm: RULES_TARGET_PER_ARM, arms: { control: summary.control.mature, treatment: summary.treatment.mature },
      reached: RULES_ARMS.every((name) => summary[name].mature >= RULES_TARGET_PER_ARM),
    },
    early: earlyOf(summary, h1, ctx),
    arms: summary, h1, guardrails,
    breaches: Object.entries(guardrails).filter(([, v]) => v.breach).map(([k]) => k), warnings,
  };
}
