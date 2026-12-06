// admit(job): every gate a run passes before it starts, in one place (03 section 3.3). The engine, `apm-flow spawn
// --dry-run` and `apm-flow admit` all call it, so the cap, holds and provider choice can no longer disagree between
// start paths (root cause R1).
//
// admit() itself is pure: everything it looks at comes in `ctx`, which gatherAdmitContext() reads from the state
// directory (and GitHub, for the issue). It returns
//   { ok, provider, model, thinking, permission, reasons[], notes[], paseo, job }
// where reasons[] lists every gate that refused (all of them, not just the first) and notes[] what the caller should
// know without refusing (a fallback provider, a thinking level mapped down).
import fs from "node:fs";
import path from "node:path";
import { parseLedgerLine } from "../ledger.mjs";
import { activeLock, fleetHold } from "../mergelock.mjs";
import { modelChoice, modelForRole, effortForRole, PERMISSION_MODES } from "../protocol.mjs";
import { readHolds } from "../holds.mjs";
import { resolveProvider, roleProviders } from "../providers.mjs";
import { numbersIn } from "../state.mjs";
import { providerQuotaStatus, readProviderCooldowns } from "../watch.mjs";
import { toPaseo } from "./models.mjs";
import { activeByRole, isActive, listRuns, refOf, ROLE_PHASE, RUN_ROLES } from "./runs.mjs";

// Concurrent runs per role. The implementer cap is dispatch.maxImplementers; the others are kit defaults until the
// config v2 profiles (W5) make them settable.
export const DEFAULT_CAPACITY = { planner: 2, verifier: 3, reviewer: 4, lander: 1, setup: 1, deployer: 1 };
// Role -> permission policy (03 section 3.6). The per-provider compiler is W4; until then every policy runs in
// dispatch.permissionMode, as today.
export const ROLE_POLICY = { implementer: "implement", lander: "land", verifier: "review", reviewer: "review", planner: "read", setup: "implement", deployer: "deploy" };
// The roles that start work on an issue (dependencies and deferrals apply to them).
const STARTS_WORK = ["implementer", "planner"];

export const capacityFor = (config, role) => (role === "implementer" ? config.dispatch?.maxImplementers ?? 5 : DEFAULT_CAPACITY[role] ?? 1);

// Checks the job's shape. Returns the problems (usage errors), empty when fine.
export function jobProblems(job) {
  const p = [];
  if (!RUN_ROLES.includes(job.role)) p.push(`role is one of ${RUN_ROLES.join(", ")}`);
  if (job.issue != null && !(job.issue > 0)) p.push("issue: a number");
  if (job.pr != null && !(job.pr > 0)) p.push("pr: a number");
  if (!job.issue && !job.pr && job.role !== "setup") p.push("an issue or a PR is required");
  if (["lander", "verifier", "reviewer"].includes(job.role) && !job.pr) p.push(`the ${job.role} works on a PR: pr is required`);
  return p;
}

// The issue numbers an issue body depends on (dependsPattern), without itself.
export function dependenciesOf(body, pattern, self = null) {
  if (!body || !pattern) return [];
  let re;
  try {
    re = new RegExp(pattern, "g");
  } catch {
    return [];
  }
  return [...new Set([...String(body).matchAll(re)].map((m) => Number(m[1])).filter((n) => n > 0 && n !== self))];
}

const holdNumber = (key) => Number(/^#?(\d+):/.exec(String(key))?.[1]) || null;

export function admit(job, ctx) {
  const { config } = ctx;
  const reasons = [];
  const notes = [];
  const problems = jobProblems(job);
  if (problems.length) return { ok: false, provider: null, model: null, thinking: null, permission: null, reasons: problems, notes, paseo: null, job };
  const role = job.role;
  const force = Boolean(job.force);

  // 1. Fleet hold, merge lock, pauses.
  if (ctx.fleetHold) reasons.push(`fleet hold: PR #${ctx.fleetHold.pr} is landing an upgrade; nothing starts until it releases`);
  if (role === "lander" && ctx.mergeLock && ctx.mergeLock.pr !== job.pr) reasons.push(`merge lock: PR #${ctx.mergeLock.pr} is landing; one landing at a time`);
  if (ctx.paused?.all) reasons.push(`paused: ${ctx.paused.all}`);

  // 2. One live run per role and target.
  const ref = refOf({ ref: { issue: job.issue ?? null, pr: job.pr ?? null } });
  const dup = (ctx.activeRuns || []).find((r) => r.role === role && r.ref === ref);
  if (dup) reasons.push(`already running: ${ref} ${role}${dup.run ? ` (run ${dup.run})` : ""}`);

  // 3. Capacity per role.
  const cap = ctx.capacity?.[role] ?? capacityFor(config, role);
  const busy = ctx.active?.[role] ?? 0;
  if (busy >= cap) reasons.push(`capacity: ${busy} of ${cap} ${role} slots busy`);

  // 4. Dependencies, deferrals, holds.
  if (STARTS_WORK.includes(role) && job.issue) {
    const deps = job.dependsOn ?? dependenciesOf(ctx.issue?.body, config.dependsPattern, job.issue);
    const open = ctx.openIssues ? deps.filter((n) => ctx.openIssues.has(n)) : [];
    if (open.length) reasons.push(`depends on open ${open.map((n) => `#${n}`).join(", ")}`);
    if (ctx.deferred?.has(job.issue)) reasons.push(`deferred: #${job.issue} is in deferred.txt`);
    if (role === "implementer" && job.phase !== "revise" && !job.continuation && ctx.handled?.has(job.issue)) reasons.push(`handled: #${job.issue} is in handled.txt (already dispatched)`);
  }
  for (const h of ctx.held || []) {
    const n = holdNumber(h.key);
    if (n && (n === job.issue || n === job.pr)) reasons.push(`held: ${h.key} (${h.reason || "no reason"})`);
  }

  // 5. Provider policy, quota and cooldowns. A named provider must be one the role allows (unless forced) and is never
  // swapped; without one, the first available in the role's list wins, as selectProvider does.
  const allowed = roleProviders(config, role);
  let provider = null;
  if (job.provider) {
    if (!allowed.includes(job.provider) && !force) reasons.push(`provider policy: ${job.provider} is not among ${role}'s providers (${allowed.join(", ")})`);
    const st = force ? { available: true } : ctx.providerStatus?.(job.provider, { role, land: role === "lander", startWork: role === "implementer" && job.phase !== "revise" && !job.pr }) ?? { available: true };
    if (!st.available) reasons.push(`quota: ${job.provider} unavailable (${st.detail})`);
    provider = job.provider;
  } else {
    const checked = allowed.map((t) => ({ t, st: force ? { available: true } : ctx.providerStatus?.(t, { role, land: role === "lander", startWork: role === "implementer" && job.phase !== "revise" && !job.pr }) ?? { available: true } }));
    const hit = checked.find((c) => c.st.available);
    if (hit) {
      provider = hit.t;
      if (hit !== checked[0]) notes.push(`fallback to ${hit.t}: ${checked.slice(0, checked.indexOf(hit)).map((c) => `${c.t} ${c.st.detail}`).join("; ")}`);
    } else reasons.push(`quota: no ${role} provider available (${checked.map((c) => `${c.t} ${c.st.detail}`).join("; ")})`);
  }
  if (provider && ctx.paused?.providers?.[provider]) reasons.push(`paused: ${provider} (${ctx.paused.providers[provider]})`);

  // 6. Model, thinking and permission for the chosen provider.
  let model = null;
  let thinking = null;
  let paseo = null;
  if (provider) {
    let p;
    try {
      p = resolveProvider(config, provider);
    } catch (e) {
      reasons.push(`provider: ${e.message}`);
    }
    if (p) {
      if (role === "implementer" || role === "lander") {
        const choice = modelChoice(ctx.issue || {}, p, config.labels || [], job.effort ?? "");
        model = job.model ?? choice.model ?? "";
        thinking = choice.effort || "";
      } else {
        model = job.model ?? modelForRole(p, role);
        thinking = effortForRole(p, role, job.effort ?? "");
      }
      if (job.effort) thinking = job.effort;
      paseo = toPaseo(provider, model, thinking);
      notes.push(...paseo.notes);
    }
  }
  const mode = PERMISSION_MODES.includes(config.dispatch?.permissionMode) ? config.dispatch.permissionMode : "accept-edits";
  const permission = { policy: ROLE_POLICY[role], mode };
  return { ok: reasons.length === 0, provider, model: model || null, thinking: thinking || null, permission, reasons, notes, paseo, job: { ...job, phase: job.phase ?? ROLE_PHASE[role] } };
}

// Running lines in agents.md that no registry run accounts for (agents started by older paths), as { role, ref, run }.
export function legacyActive(ledgerText, runs) {
  const known = new Set(runs.map((r) => r.run));
  return String(ledgerText || "")
    .split("\n")
    .map(parseLedgerLine)
    .filter((l) => l && l.status === "running" && !(l.run && known.has(l.run)))
    .map((l) => ({ role: l.role, ref: l.ref, run: l.run }));
}

// The pauses on disk today: PAUSED_DISPATCH (by hand) stops everything; PAUSED (the quota guard) is reported by the
// provider status instead, so it is not a pause of its own here.
export function readPauses(dir) {
  const file = path.join(dir, "PAUSED_DISPATCH");
  let all = null;
  try {
    all = fs.readFileSync(file, "utf8").trim() || "PAUSED_DISPATCH is set";
  } catch {}
  return { all, providers: {} };
}

// Everything admit() needs, from the state directory (and gh for the issue when given). opts: { gh, job, now,
// probe (quota probes; default false: cached readings only), working (Working-labelled issues from a snapshot) }.
export function gatherAdmitContext(config, dir, { gh = null, job = {}, now = Date.now(), probe = false, working = null, issue = undefined, openIssues = undefined } = {}) {
  const runs = listRuns(dir);
  const ledgerFile = path.join(dir, "agents.md");
  const legacy = legacyActive(fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, "utf8") : "", runs);
  const activeRuns = [...runs.filter(isActive).map((r) => ({ role: r.role, ref: refOf(r), run: r.run })), ...legacy];
  const active = activeByRole(runs);
  for (const l of legacy) active[l.role] = (active[l.role] || 0) + 1;
  if (working != null) active.implementer = Math.max(active.implementer || 0, working);
  let iss = issue;
  if (iss === undefined && gh && job.issue) {
    try {
      iss = gh.json("api", `repos/{owner}/{repo}/issues/${job.issue}`);
    } catch {
      iss = null;
    }
  }
  let open = openIssues;
  if (open === undefined && gh && job.issue && STARTS_WORK.includes(job.role)) {
    const deps = dependenciesOf(iss?.body, config.dependsPattern, job.issue);
    open = new Set();
    for (const n of deps) {
      try {
        if (gh.json("api", `repos/{owner}/{repo}/issues/${n}`)?.state === "open") open.add(n);
      } catch {
        open.add(n); // unknown counts as open: never start work on a dependency we could not check
      }
    }
  }
  const cooldownState = readProviderCooldowns(dir, now);
  return {
    config, now, runs, activeRuns, active,
    fleetHold: fleetHold(dir, now), mergeLock: activeLock(dir, now), paused: readPauses(dir),
    held: readHolds(dir, now),
    deferred: numbersIn(path.join(dir, "deferred.txt")), handled: numbersIn(path.join(dir, "handled.txt")),
    issue: iss ?? null, openIssues: open ?? null,
    providerStatus: (target, { land = false, startWork = false } = {}) => providerQuotaStatus(config, dir, target, { now, probe, ignoreQuota: land, startWork, cooldownState }),
  };
}

// One line for people: `admit #12 implementer: ok on claude (model sonnet, thinking medium; policy implement, mode
// accept-edits)` or `admit ...: refused: reason; reason`.
export function formatAdmit(d) {
  const j = d.job;
  const target = [j.issue ? `#${j.issue}` : null, j.pr ? `PR #${j.pr}` : null].filter(Boolean).join(" ");
  const what = `${target} ${j.role}${j.phase && j.phase !== ROLE_PHASE[j.role] ? ` (${j.phase})` : ""}`;
  const on = d.provider ? ` on ${d.provider} (model ${d.model || "(default)"}, thinking ${d.thinking || "(default)"}; policy ${d.permission?.policy}, mode ${d.permission?.mode})` : "";
  const paseo = d.paseo ? `\n  paseo: ${d.paseo.provider}/${d.paseo.model || "(default)"}${d.paseo.thinking ? ` thinking ${d.paseo.thinking}` : ""}` : "";
  const notes = d.notes.length ? `\n  note: ${d.notes.join("\n  note: ")}` : "";
  return d.ok ? `admit ${what}: ok${on}${paseo}${notes}` : `admit ${what}: refused${on}\n  - ${d.reasons.join("\n  - ")}${notes}`;
}
