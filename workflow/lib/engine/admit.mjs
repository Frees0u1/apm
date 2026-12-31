// admit(job): every gate a run passes before it starts, in one place. The engine and `apm-flow admit`
// both call it, so the cap, pauses, holds and provider choice cannot disagree between start paths.
//
// admit() itself is pure: everything it looks at comes in `ctx`, which gatherAdmitContext() reads from the run
// registry, the config runtime layer (pauses, holds, deferrals) and the effective config (capacity, providers and
// models per role). It returns
//   { ok, provider, model, thinking, permission, reasons[], selfClearing, notes[], paseo, job }
// where reasons[] lists every gate that refused (all of them, not just the first), selfClearing says every one of them
// clears by itself (a quota refusal, a pause that is the engine's quota pause or has an end time) and notes[] what the
// caller should know without refusing (a fallback provider, a thinking level mapped down).
import { ignore } from "../../../shared/ignore.mjs";
import { labelNames } from "../../../shared/queue-order.mjs";
import { skillsDriftText } from "../../../shared/skills-drift.mjs";
import { parkedReason, parkedWork } from "../parked.mjs";
import { normalizeIssue } from "./snapshot.mjs";
import { hasManualLabel, isEpic, issueDependencies, issueFromBranch, modelChoice, modelForRole, effortForRole } from "../protocol.mjs";
import { modeFor, rolePolicy } from "../policy.mjs";
import { allParticipatingProviders, resolveProvider, roleProviders, parseTarget } from "../providers.mjs";
import { conditionMet } from "../config/runtime.mjs";
import { toPaseo } from "./models.mjs";
import { balancing, loadOf, pickProvider } from "./balancer.mjs";
import { readUsage } from "./quota.mjs";
import { activeByRole, listRuns, ownsTarget, refOf, ROLE_PHASE, RUN_ROLES } from "./runs.mjs";
import { activeBindings, listBindings, readBinding, sourceOf } from "./implementers.mjs";
import { openDecisions } from "./decisions.mjs";
import { readWorks } from "./work.mjs";
import { parseReviewCause, reviewerHeadOf, reviewerPrOf, reviewerSlotOf } from "./reviews.mjs";
import { readQueue } from "./store.mjs";
import { filesState } from "./state/index.mjs";
import { isSplit, issueSize, needsBrowser, planState } from "../plan.mjs";
import { canRunBrowser } from "../providers/index.mjs";
import { extractRemoteCompleted, findCompletedDuplicate, formatDuplicateMatch } from "./duplicate-work.mjs";

// Concurrent runs per role: dispatch.capacity.<role> from the effective config; without it the role takes these kit
// defaults.
export const DEFAULT_CAPACITY = { implementer: 5, planner: 2, verifier: 3, reviewer: 4, setup: 1, "follow-up": 1 };
// The roles that start work on an issue (dependencies, deferrals and no-new-work drain apply to them).
const STARTS_WORK = ["implementer", "planner"];
// A new-issue start (not a turn of a bound implementer, a PR-attached run, or a continuation of in-flight work).
export const isNewWork = (job) => STARTS_WORK.includes(job.role) && (job.phase ?? ROLE_PHASE[job.role]) === ROLE_PHASE[job.role] && !job.pr && !job.continuation && !job.turn;

// A start the parked-epic rule judges: new work, and also any planner start for an issue, with or without a PR
// (`apm-flow start planner 10 --pr 30` still plans issue 10).
const startsParkable = (job) => isNewWork(job) || (job.role === "planner" && !job.continuation && !job.turn);

// Capacity counts runs only: for implementers, the ones running a turn. A bound implementer waiting for its next turn
// takes no slot; dispatch.maxOpenIssues bounds how many issues hold a binding (default twice the implementer cap).
// The follow-up role never runs two at once, whatever the config says: its runs read one shared question list.
export const capacityFor = (config, role) => {
  const cap = config.dispatch?.capacity?.[role] ?? DEFAULT_CAPACITY[role] ?? 1;
  return role === "follow-up" ? Math.min(cap, 1) : cap;
};
export const maxOpenIssuesFor = (config) => config.dispatch?.maxOpenIssues ?? 2 * capacityFor(config, "implementer");

// One structured admission fact beside an admission reason string, aligned by index with reasons.
// kind is capacity, quota or paused; every other gate gives null. Fields the gate does not own stay null.
export function admissionFact(kind, fields = {}) {
  if (!kind) return null;
  return {
    kind,
    role: fields.role ?? null,
    busy: fields.busy ?? null,
    cap: fields.cap ?? null,
    provider: fields.provider ?? null,
    window: fields.window ?? null,
    percent: fields.percent ?? null,
    threshold: fields.threshold ?? null,
    resetsAt: fields.resetsAt ?? null,
    by: fields.by ?? null,
    // Only the probe kind carries the probe fact: the other facts keep their shape.
    ...(kind === "probe" && fields.probe ? { probe: fields.probe } : {}),
  };
}

// The author of a pause from its reason text (`, by <name>`), or null.
function pauseBy(text) {
  const m = String(text ?? "").match(/, by ([^,]+)\s*$/);
  return m ? m[1].trim() : null;
}

// Checks the job's shape. Returns the problems (usage errors), empty when fine.
export function jobProblems(job) {
  const p = [];
  if (!RUN_ROLES.includes(job.role)) p.push(`role is one of ${RUN_ROLES.join(", ")}`);
  if (job.issue != null && !(job.issue > 0)) p.push("issue: a number");
  if (job.pr != null && !(job.pr > 0)) p.push("pr: a number");
  if (!job.issue && !job.pr && job.role !== "setup" && !(job.role === "follow-up" && job.followUp)) p.push(job.role === "follow-up" ? "followUp is required" : "an issue or a PR is required");
  if (["verifier", "reviewer"].includes(job.role) && !job.pr) p.push(`the ${job.role} works on a PR: pr is required`);
  return p;
}

// The issue numbers an issue depends on (an issue: native "blocked by" first, then its body; a string: a body), without itself.
export const dependenciesOf = (issue, pattern, self = null) => issueDependencies(issue, pattern, self);

// Whether a live run of the same role already covers the job's target. A reviewer is told apart by PR, slot and head.
function duplicateRun(job, ctx, ref) {
  const role = job.role;
  return (ctx.activeRuns || []).find((r) => {
    if (r.role !== role || r.run === job.resumeRun) return false;
    if (role !== "reviewer") return r.ref === ref;
    if (job.cause && (r.cause ?? r.startedBy?.cause) === job.cause) return true;
    const jobPr = job.pr ?? parseReviewCause(job.cause)?.pr ?? null;
    const runPr = reviewerPrOf(r);
    const sameTarget = jobPr != null && runPr != null ? runPr === jobPr : r.ref === ref;
    if (!sameTarget) return false;
    const jobSlot = job.review?.slot ?? parseReviewCause(job.cause)?.slot ?? null;
    const runSlot = reviewerSlotOf(r);
    if (runSlot !== jobSlot) return false;
    const jobHead = job.review?.head ?? null;
    const runHead = reviewerHeadOf(r);
    return !jobHead || !runHead || runHead === jobHead;
  });
}

// 4. Dependencies, deferrals and holds of the target.
function dependencyGates(job, ctx, reasons) {
  if (STARTS_WORK.includes(job.role) && job.issue) {
    const deps = job.dependsOn ?? dependenciesOf(ctx.issue, ctx.config.dependsPattern, job.issue);
    const open = ctx.openIssues ? deps.filter((n) => ctx.openIssues.has(n)) : [];
    if (open.length) reasons.push(`depends on open ${open.map((n) => `#${n}`).join(", ")}`);
    const d = ctx.deferred?.get(job.issue);
    if (d !== undefined) reasons.push(`deferred: #${job.issue}${d ? ` (${d})` : ""}`);
  }
  for (const h of ctx.held || []) {
    // Issues and PRs share one number sequence on GitHub, so a hold's number names one of them either way.
    if ([h.issue, h.pr].some((n) => n && (n === job.issue || n === job.pr))) reasons.push(`held: ${h.pr ? `PR #${h.pr}` : `#${h.issue}`} (${h.reason || "no reason"})`);
  }
}

// 4b. The plan gate (docs/architecture-v3 section 4): a new implementer starts only on the issue's valid plan, and
// never on a tracker (a plan of the largest size: its child issues are the work). A bound implementer's turns are
// not new work: its plan is frozen.
function planGate(job, ctx, reasons) {
  if (job.role !== "implementer" || !isNewWork(job)) return;
  const labeledSize = issueSize(ctx.issue, ctx.config);
  if (!ctx.plan?.ok) reasons.push(`plan: ${ctx.plan?.reason ?? `#${job.issue} has no checked plan`}`);
  else if (ctx.plan.split) reasons.push(`plan: #${job.issue} is planned ${ctx.plan.size}, a tracker: its child issues are the work`);
  else if (labeledSize && ctx.plan.size && labeledSize !== ctx.plan.size) reasons.push(`plan: #${job.issue} size label is ${labeledSize}, but its plan is ${ctx.plan.size}`);
}

// The gates --force skips: manual and epic labels, an open decision, a pending pause, a completed/merged duplicate.
function unforcedGates(job, ctx, reasons) {
  const startsWork = STARTS_WORK.includes(job.role);
  if (hasManualLabel(ctx.issue)) reasons.push(`manual: #${ctx.issue.number ?? job.issue} is managed manually`);
  else if (hasManualLabel(ctx.pr)) reasons.push(`manual: #${ctx.pr.number ?? job.pr} is managed manually`);
  if (startsWork && isEpic(ctx.issue)) reasons.push(`epic: #${ctx.issue.number ?? job.issue} is an epic: its items are the work`);
  if (isNewWork(job) && job.issue && ctx.openDecision) reasons.push(`waiting on maintainer: decision ${ctx.openDecision.id} (${ctx.openDecision.kind})`);
  if (isNewWork(job) && job.issue && ctx.completedDuplicate && !ctx.completedDuplicate.waived) reasons.push(`duplicate: #${ctx.issue?.number ?? job.issue} matches ${formatDuplicateMatch(ctx.completedDuplicate)}`);
  if (startsWork && job.issue && ctx.pendingPause) reasons.push(`pause pending: #${job.issue}`);
}

// 4b2. The parked-epic gate (workflow/spec/states.md, Epic:Parked): new planner and implementer work on an item of a
// parked epic, or on its split child, never starts. --force does not skip it. A bound turn is not new work. When the
// open issues could not be read, eligibility is unknown and the start waits.
function parkedGate(job, ctx, reasons) {
  if (!startsParkable(job) || !job.issue) return;
  if (ctx.parkedUnknown) reasons.push(`parked: cannot read the open issues to check Epic:Parked for #${job.issue}`);
  else if (ctx.parked?.has(job.issue)) reasons.push(`${parkedReason(ctx.parked, job.issue)}: new work on #${job.issue} waits until Epic:Parked is removed`);
}

// 4 to 4b: what the work itself must satisfy, in the order the reasons list them.
function workGates(job, ctx, reasons) {
  dependencyGates(job, ctx, reasons);
  planGate(job, ctx, reasons);
  parkedGate(job, ctx, reasons);
  if (!job.force) unforcedGates(job, ctx, reasons);
}

// 4c. Capacity per role. Listed after the plan and decision reasons, so a line that shows a plan problem and a full
// pool names the plan problem first. 4d. Open issues: a new implementer binding only while fewer than
// dispatch.maxOpenIssues bindings are in the active queue; a binding that waits (stalled, needing the maintainer,
// failed, waiting for quota) takes no slot.
function capacityGates(job, ctx, reasons, pushFact) {
  const { config } = ctx;
  const role = job.role;
  const cap = ctx.capacity?.[role] ?? capacityFor(config, role);
  const busy = ctx.active?.[role] ?? 0;
  // The turn of a binding whose session is already live in the backend claims that session: it takes no new slot.
  if (busy >= cap && !ctx.orphanTurn) {
    reasons.push(`capacity: ${busy} of ${cap} ${role} slots busy`);
    pushFact(admissionFact("capacity", { role, busy, cap }));
  }
  if (role === "implementer" && isNewWork(job) && ctx.bound && !ctx.bound.has(job.issue)) {
    const open = maxOpenIssuesFor(config);
    const held = ctx.activeBound?.size ?? ctx.bound.size;
    if (held >= open) {
      reasons.push(`open issues: ${held} of ${open} issues hold an active implementer`);
      pushFact(admissionFact("capacity", { role, busy: held, cap: open }));
    }
  }
}

// What a target's provider pauses and quota say. Every pause that applies to a target: its own and its base provider's.
// All of them show in the reason, and the target clears by itself only when every one of them does (a maintainer's
// untimed pause beside a quota pause holds it).
function providerProbe(job, ctx) {
  const role = job.role;
  const pausesOf = (t) => [...new Set([t, parseTarget(t).provider])].filter((k) => ctx.paused?.providers?.[k] !== undefined);
  const pauseOf = (t) => {
    const keys = pausesOf(t);
    return keys.length ? keys.map((k) => (keys.length > 1 ? `${k}: ` : "") + ctx.paused.providers[k]).join("; ") : null;
  };
  const pauseClears = (t) => pausesOf(t).every((k) => ctx.paused?.clears?.providers?.[k]);
  const statusOf = (t) => {
    const status = ctx.providerStatus?.(t, { role, startWork: role === "implementer" && isNewWork(job), admission: true, resumeRun: job.resumeRun ?? null });
    return job.force && !status?.hard ? { available: true } : status ?? { available: true };
  };
  return { pauseOf, pauseClears, statusOf };
}

// A provider the job names: it must be one the role allows (unless forced or pinned), and is never swapped.
function namedProvider(job, ctx, { reasons, refuse }) {
  const { config } = ctx;
  const force = Boolean(job.force);
  const allowed = roleProviders(config, job.role);
  const { pauseOf, pauseClears, statusOf } = providerProbe(job, ctx);
  let pinWait = null;
  if (!allowed.includes(job.provider) && !force && !job.pinned) reasons.push(`provider policy: ${job.provider} is not among ${job.role}'s providers (${allowed.join(", ")})`);
  else if (job.pinned && !force && !providerEnabled(config, ctx, job.provider)) reasons.push(`provider policy: ${parseTarget(job.provider).provider} is not in the active profile; its remaining work waits until it is, or until the maintainer lets it finish (apm-flow profile drain ${parseTarget(job.provider).provider}) or hands it off`);
  // A pinned turn refused for its own provider's pause or quota waits in place; pinWait lets the queue time the wait
  // (a quota-handoff card opens after a while).
  if (pauseOf(job.provider)) {
    const pauseText = pauseOf(job.provider);
    refuse(`paused: ${job.provider} (${pauseText})`, pauseClears(job.provider), admissionFact("paused", { role: job.role, provider: job.provider, by: pauseBy(pauseText) }));
    if (job.pinned) pinWait = { provider: job.provider };
  }
  const st = statusOf(job.provider);
  if (!st.available) {
    refuse(`quota: ${job.provider} unavailable (${st.detail})`, true, st.kind === "probe" ? admissionFact("probe", { role: job.role, provider: job.provider, probe: st.probe }) : admissionFact("quota", { role: job.role, provider: job.provider, window: st.window ?? null, percent: st.percent ?? null, threshold: st.threshold ?? null, resetsAt: st.resetsAt ?? null, by: st.by ?? null }));
    if (job.pinned) pinWait = { provider: job.provider };
  }
  return { provider: job.provider, providerReason: null, pinWait };
}

// The provider an engine-queued reviewer job prefers, or null when its provider is fixed. `prefer` is what reviews.mjs
// writes. A job queued before `prefer` existed names the same pick as `provider`: with no `pinned`, no `force` and the
// engine as its source it is a preference too. A maintainer's `start --provider` and a handoff's `pinned` job stay fixed.
export function preferenceOf(job) {
  // The start intent of an existing run (`continuation`, `resumeRun`) is admitted with the run's own provider: the
  // agent is created on that provider, so it is never swapped.
  if (job.role !== "reviewer" || job.force || job.pinned || job.continuation || job.resumeRun) return null;
  if (job.provider) return sourceOf(job) === "engine" ? job.provider : null;
  return job.prefer ?? null;
}

// The role's providers, each with its pause or quota status now.
function checkedProviders(job, ctx) {
  const { pauseOf, pauseClears, statusOf } = providerProbe(job, ctx);
  return roleProviders(ctx.config, job.role).map((t) => ({ t, st: pauseOf(t) ? { available: false, detail: `paused (${pauseOf(t)})`, clears: pauseClears(t) } : { ...statusOf(t), clears: true } }));
}

// A reviewer first tries a provider other than the implementer's (job.avoid), and only when none is available any of
// them. Then balancer.enabled picks the one with the most headroom and least load; otherwise the first wins.
function pickFrom(job, ctx, checked, avoid) {
  const { config } = ctx;
  const role = job.role;
  const live = checked.filter((c) => c.st.available);
  const apart = role === "reviewer" && avoid ? live.filter((c) => c.t !== avoid) : [];
  const pool = apart.length ? apart : live;
  const startWork = role === "implementer" && isNewWork(job);
  const picked = balancing(config, role) && pool.length > 1
    ? pickProvider({ config, usage: ctx.usage ?? null, now: ctx.now, candidates: pool.map((c) => c.t), load: loadOf(ctx.runs), startWork })
    : null;
  return { apart, picked, hit: picked?.target ? pool.find((c) => c.t === picked.target) : pool[0] };
}

// Whether a start is new implementer work that the plan says needs a browser.
const browserWork = (job, ctx) => job.role === "implementer" && isNewWork(job) && ctx.plan?.ok === true && ctx.plan.browser === true;

// The role's providers for a pick. New implementer work that starts a browser never goes to a provider that cannot run
// one: each is dropped with a note, and when none is left the start is refused (null). A forced start keeps the list;
// its decision still records the need.
function pickList(job, ctx, { refuse, notes }) {
  const checked = checkedProviders(job, ctx);
  if (!browserWork(job, ctx) || job.force) return checked;
  const skipped = checked.filter((c) => !canRunBrowser(c.t));
  notes.push(...skipped.map((c) => `${c.t} skipped: cannot run a browser`));
  const left = checked.filter((c) => canRunBrowser(c.t));
  if (left.length) return left;
  refuse(`#${job.issue} needs a browser (its plan is marked browser: true or touches a verification entry with browser: true), but no ${job.role} provider can run one (${skipped.map((c) => c.t).join(", ") || "none listed"})`);
  return null;
}

// No provider fixed: the preferred one when it can take work, else the first available in the role's list, or the
// The structured fact for a `no provider available` refusal: paused when the first
// provider waits on a pause, quota when it carries quota fields, else null.
function noProviderFact(role, checked) {
  const first = checked[0] ?? null;
  if (!first) return null;
  if (String(first.st.detail ?? "").startsWith("paused (")) return admissionFact("paused", { role, provider: first.t, by: pauseBy(first.st.detail) });
  if (first.st.kind === "probe") return admissionFact("probe", { role, provider: first.t, probe: first.st.probe });
  if (first.st.window != null || first.st.threshold != null) return admissionFact("quota", { role, provider: first.t, window: first.st.window ?? null, percent: first.st.percent ?? null, threshold: first.st.threshold ?? null, resetsAt: first.st.resetsAt ?? null, by: first.st.by ?? null });
  return null;
}

// balancer's pick.
function pickedProvider(job, ctx, sinks, prefer = null) {
  const { refuse, notes } = sinks;
  const role = job.role;
  const checked = pickList(job, ctx, sinks);
  if (!checked) return { provider: null, providerReason: null, pinWait: null };
  const wanted = prefer ? checked.find((c) => c.t === prefer) ?? null : null;
  if (wanted?.st.available) return { provider: wanted.t, providerReason: null, pinWait: null };
  // A job that carries no `avoid` (a preference queued before `avoid` was written with it) keeps the reviewer apart from
  // the implementer's provider too: admission reads it from the issue's binding.
  const avoid = job.avoid ?? (prefer ? ctx.implementerProvider ?? null : null);
  const { apart, picked, hit } = pickFrom(job, ctx, checked, avoid);
  if (!hit) {
    refuse(`no ${role} provider available (${checked.map((c) => `${c.t} ${c.st.detail}`).join("; ")})`, checked.length > 0 && checked.every((c) => c.st.clears), noProviderFact(role, checked));
    return { provider: null, providerReason: null, pinWait: null };
  }
  const why = [];
  if (picked?.target) why.push(`balancer: ${picked.reason}`);
  if (apart.length) why.push(`reviewer apart from ${avoid}`);
  why.push(...fallbackWhy(job, ctx, { checked, hit, prefer, wanted, plain: !picked?.target && !apart.length }));
  notes.push(...why);
  return { provider: hit.t, providerReason: why.length ? why.join("; ") : null, pinWait: null };
}

// The fallback notes of a pick: the first provider of the list did not take the job (or the preferred one did not), and,
// for a preference, whether the fallback puts two reviewers of one PR on one provider (the policy that keeps them apart
// is unchanged).
function fallbackWhy(job, ctx, { checked, hit, prefer, wanted, plain }) {
  if (!prefer) return plain && hit !== checked[0] ? [`fallback to ${hit.t}: ${checked.slice(0, checked.indexOf(hit)).map((c) => `${c.t} ${c.st.detail}`).join("; ")}`] : [];
  const gone = wanted ? wanted.st.detail : `is not among the ${job.role} providers (${checked.map((c) => c.t).join(", ")})`;
  const out = [`fallback to ${hit.t}: ${prefer} ${gone}`];
  const slot = job.review?.slot ?? parseReviewCause(job.cause)?.slot ?? null;
  if (job.pr && (ctx.reviewerProviders ?? []).some((x) => x.pr === job.pr && x.slot !== slot && x.provider === hit.t)) out.push(`reviewers of PR #${job.pr} share ${hit.t}`);
  return out;
}

// 5. Provider policy and availability: a provider pause (a rate-limit cooldown is one), and quota when the caller
// passes providerStatus. A named provider must be one the role allows (unless forced, or pinned: a bound implementer
// or a suspended run keeps the model it started with, as long as the active profile still uses its provider for some
// role, or a drain entry lets that provider finish its remaining work; otherwise the pinned work waits in place until
// the profile uses the provider again, a drain entry names it, or the maintainer hands it off) and is never swapped;
// without one, the first available in the role's list wins. --force ignores quota, never a pause.
// An engine-queued reviewer's provider is a preference: it is used when it can take work, and the next provider of the
// role's list takes the job when it cannot (a pause, no quota, or out of the effective list after an override).
// Returns the provider, why the engine chose it (a balancer pick, a fallback, a reviewer kept apart; null for a named
// or pinned one) and the pin wait.
function chooseProvider(job, ctx, sinks) {
  const prefer = preferenceOf(job);
  return job.provider && !prefer ? namedProvider(job, ctx, sinks) : pickedProvider(job, ctx, sinks, prefer);
}

// 6. Model, thinking and the Paseo form for the chosen provider.
function modelFor(job, ctx, provider, { reasons, notes }) {
  const none = { model: null, thinking: null, paseo: null };
  if (!provider) return none;
  const { config } = ctx;
  let p;
  try {
    p = resolveProvider(config, provider);
  } catch (e) {
    reasons.push(`provider: ${e.message}`);
    return none;
  }
  let model;
  let thinking;
  if (job.role === "implementer") {
    const choice = modelChoice(ctx.issue || {}, p, config.labels || [], job.effort ?? "");
    model = job.model ?? choice.model ?? "";
    thinking = choice.effort || "";
  } else {
    model = job.model ?? modelForRole(p, job.role);
    thinking = effortForRole(p, job.role, job.effort ?? "");
  }
  if (job.effort) thinking = job.effort;
  const paseo = toPaseo(provider, model, thinking, { explicitEffort: Boolean(job.effort) });
  notes.push(...paseo.notes);
  return { model, thinking, paseo };
}

// A person's `apm-flow start` (cause `start…`, not an agent's `start:agent:…`). A maintainer's signal (`signal:…`) is
// the engine's own work.
const personStart = (job) => String(job.cause ?? "").startsWith("start") && sourceOf(job) === "maintainer";

// 1. A dispatch-wide pause (or no-new-work drain for new issue starts). 1a. The host start budget (host-load.mjs): no
// new start left on a host with little CPU headroom. A person's `apm-flow start` and --force are not limited.
function dispatchGates(job, ctx, refuse) {
  if (ctx.paused?.all) return refuse(`paused: ${ctx.paused.all}`, Boolean(ctx.paused.clears?.all), admissionFact("paused", { role: job.role, by: pauseBy(ctx.paused.all) }));
  if (!isNewWork(job)) return;
  if (ctx.paused?.noNew) refuse(`paused (no new work): ${ctx.paused.noNew}`, Boolean(ctx.paused.clears?.noNew), admissionFact("paused", { role: job.role, by: pauseBy(ctx.paused.noNew) }));
  else if (ctx.hostStarts?.left <= 0 && !job.force && !personStart(job)) refuse(ctx.hostStarts.reason, true);
}

export function admit(job, ctx) {
  const { config } = ctx;
  const reasons = [];
  const reasonFacts = [];
  // The refusals that clear by themselves: decided from the pause records and the quota status, never from the text.
  const clearing = [];
  const refuse = (text, clears = false, fact = null) => {
    reasons.push(text);
    reasonFacts.push(fact ?? null);
    if (clears) clearing.push(text);
  };
  const syncFacts = () => {
    while (reasonFacts.length < reasons.length) reasonFacts.push(null);
  };
  const notes = [];
  const problems = jobProblems(job);
  if (problems.length) return { ok: false, provider: null, model: null, thinking: null, permission: null, reasons: problems, reasonFacts: problems.map(() => null), selfClearing: false, notes, paseo: null, job };
  const role = job.role;

  dispatchGates(job, ctx, refuse);
  syncFacts();

  // 1b. Skills/CLI version drift (hot-update window): hold non-setup runs until skills match the CLI version.
  // Skills of an older build of the same major version (blocking: false) only add a note. A string entry (an older
  // engine.json) cannot be judged and blocks.
  const drift = ctx.skillsDrift ?? [];
  const textOf = (d) => skillsDriftText(d);
  const blockingDrift = drift.filter((d) => typeof d === "string" || d.blocking !== false);
  if (role !== "setup" && blockingDrift.length) refuse(`skills drift: ${blockingDrift.map(textOf).join("; ")}`, true);
  else if (role !== "setup" && drift.length) notes.push(`older skills still work: ${drift.map(textOf).join("; ")}`);

  // 2. One live run per role and target.
  const ref = refOf({ ref: { issue: job.issue ?? null, pr: job.pr ?? null, followUp: job.followUp ?? null } });
  const dup = duplicateRun(job, ctx, ref);
  if (dup) reasons.push(`already running: ${ref} ${role}${dup.run ? ` (run ${dup.run})` : ""}`);
  syncFacts();

  workGates(job, ctx, reasons);
  syncFacts();
  capacityGates(job, ctx, reasons, (fact) => reasonFacts.push(fact ?? null));
  syncFacts();

  const { provider, providerReason, pinWait } = chooseProvider(job, ctx, { reasons, refuse, notes });
  syncFacts();
  const { model, thinking, paseo } = modelFor(job, ctx, provider, { reasons, notes });
  syncFacts();
  // The role's policy (with the profile's override); the mode comes from the policy compiler.
  const rp = rolePolicy(config, role);
  const permission = { policy: rp.policy, caps: rp.caps, mode: modeFor(rp.caps) };
  return { ok: reasons.length === 0, provider, providerReason, model: model || null, thinking: thinking || null, permission, reasons, reasonFacts, selfClearing: reasons.length > 0 && clearing.length === reasons.length, pinWait, notes, paseo, ...(browserWork(job, ctx) ? { browser: true } : {}), job: { ...job, phase: job.phase ?? ROLE_PHASE[role] } };
}

// Whether pinned work (a bound implementer's turn, a suspended run) may run on target: the active profile uses its
// provider for some role, or a drain entry lets that provider finish its remaining work (it never takes new work).
export const providerEnabled = (config, ctx, target) => {
  const base = parseTarget(target).provider;
  return allParticipatingProviders(config).includes(base) || Boolean(ctx?.draining?.has(base));
};

// Whether pinned work on target has lost its provider: the active profile dropped it and no drain entry names it (or the
// config no longer defines it). The one test behind the pin stall and the give-way of a suspended run (recovery.mjs).
export const providerDropped = (config, ctx, target) => Boolean(target) && !providerEnabled(config, ctx, target);

// The handoff stall reason for a refused bound turn, or null when it should wait: a pinned provider the config no
// longer defines (a resolve error), or one the active profile dropped (only the profile's own providers run, and no
// board or CLI control could otherwise move the binding). Pauses, holds, quota and capacity wait instead.
export function pinnedStallReason(config, ctx, provider, reasons) {
  const gone = provider && reasons.find((r) => r.startsWith("provider: "));
  if (gone) return `the pinned provider ${provider} cannot be used (${gone.slice("provider: ".length)})`;
  if (providerDropped(config, ctx, provider)) return `the pinned provider ${provider} is not in the active profile (${reasons.join("; ")}); switch back, drain it, or hand it off`;
  return null;
}

// Whether a stall reason is a pin stall (pinnedStallReason wrote it): only those lift themselves on recovery.
export const isPinStall = (reason) => typeof reason === "string" && reason.startsWith("the pinned provider ");

// The runtime layer as admit() reads it: { paused: {all, providers}, held: [{issue, pr, reason}], deferred: Map issue ->
// reason, draining: Set of providers outside the profile whose pinned work may finish }. store is a ConfigStore (null: no runtime entries). A deferral whose label condition is met no longer counts.
// An unreadable runtime.json refuses everything: a pause written there must never be skipped.
export function runtimeGates(store, { issue = null } = {}) {
  // paused.clears: for each pause, whether it clears by itself (the engine's quota pause, or one with an end time).
  const out = { paused: { all: null, noNew: null, providers: {}, clears: { all: false, noNew: false, providers: {} } }, held: [], deferred: new Map(), draining: new Set() };
  if (!store) return out;
  let entries;
  try {
    entries = store.runtime();
  } catch (e) {
    out.paused.all = `runtime entries unreadable: ${e.message}`;
    return out;
  }
  const why = (e) => `${e.reason || "no reason"}${e.waitFor?.length ? ` (waiting for ${e.waitFor.map((n) => `#${n}`).join(", ")} to complete)` : ""}${typeof e.until === "string" ? ` until ${e.until}` : ""}, by ${e.by}`;
  const clears = (e) => typeof e.until === "string" || (e.by === "engine" && String(e.reason || "").startsWith("quota:"));
  for (const e of entries) {
    if (e.kind === "pause" && !e.provider) {
      if (e.noNew) {
        if (out.paused.noNew === null) [out.paused.noNew, out.paused.clears.noNew] = [why(e), clears(e)];
      } else if (out.paused.all === null) [out.paused.all, out.paused.clears.all] = [why(e), clears(e)];
    }
    else if (e.kind === "pause") {
      // Pauses of one provider stack (the engine's quota pause beside a maintainer's): all are named, and it clears only if all do.
      const p = out.paused.providers;
      out.paused.clears.providers[e.provider] = (p[e.provider] === undefined || out.paused.clears.providers[e.provider]) && clears(e);
      p[e.provider] = p[e.provider] === undefined ? why(e) : `${p[e.provider]}; ${why(e)}`;
    }
    else if (e.kind === "drain") out.draining.add(e.provider);
    else if (e.kind === "hold") out.held.push({ issue: e.issue ?? null, pr: e.pr ?? null, reason: why(e), ...(e.paused ? { paused: true } : {}) });
    else if (e.kind === "defer") {
      const labels = issue?.number === e.issue ? labelNames(issue) : [];
      if (!conditionMet(e.until, labels)) out.deferred.set(e.issue, why(e));
    }
  }
  return out;
}

// The issues whose bound session is live in the backend with no live implementer run (`orphanLive`). Each takes one
// implementer slot. `exceptIssue` leaves out the issue whose own turn is judged.
export function orphanSlots(state, runs, exceptIssue = null) {
  const covered = new Set(runs.filter((r) => r.role === "implementer" && ownsTarget(r)).map((r) => r.ref?.issue));
  return listBindings(state).filter((b) => b.orphanLive && b.issue !== exceptIssue && !covered.has(b.issue)).map((b) => b.issue);
}

// The provider of the issue's bound implementer, for a reviewer job (a reviewer keeps apart from it); null otherwise.
const reviewerAvoid = (state, job) => (job.role === "reviewer" && job.issue ? readBinding(state, job.issue)?.provider ?? null : null);

// The live fallback of gatherAdmitContext (no snapshot) in one GraphQL query: the job's issue (labels, body, native
// blockers with their states, last body edit and, for a new implementer, its comments) and the job's PR. Returns
// { issue, pr, states } in the shapes the snapshot path gives admit (issue.state lowercase; `states` maps each native
// blocker's number to whether it is open), or null when GraphQL cannot answer (an error, a missing issue, a blocker or
// comment list longer than one page): the caller then reads with REST, as before.
const ADMIT_QUERY = (withPr, withItems, withCompleted = false) => `query($owner:String!,$name:String!,$issue:Int!${withPr ? ",$pr:Int!" : ""}){repository(owner:$owner,name:$name){
  ${withCompleted ? "defaultBranchRef{name} closedIssues:issues(states:CLOSED,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title stateReason closedAt}} mergedPrs:pullRequests(states:MERGED,first:100,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number title baseRefName mergedAt}}" : ""}
  issue(number:$issue){number state title body createdAt updatedAt lastEditedAt editor{__typename login} author{__typename login} labels(first:50){nodes{name}} blockedBy(first:20){totalCount nodes{number state}}${withItems ? " comments(first:100){totalCount nodes{body createdAt url author{__typename login}}}" : ""}}
  ${withPr ? "pullRequest(number:$pr){number state headRefName labels(first:50){nodes{name}}}" : ""}}}`;
const livePrOf = (repo, withPr) => (withPr && repo.pullRequest
  ? { number: repo.pullRequest.number, state: String(repo.pullRequest.state).toLowerCase(), labels: (repo.pullRequest.labels?.nodes || []).map((l) => ({ name: l.name })), headRefName: repo.pullRequest.headRefName, head: { ref: repo.pullRequest.headRefName } }
  : null);
function liveAdmitRead(gh, job, { withPr, withItems, withCompleted }) {
  let repo;
  try {
    repo = gh.graphql(ADMIT_QUERY(withPr, withItems, withCompleted), { issue: job.issue, ...(withPr ? { pr: job.pr } : {}) }).repository;
  } catch (e) {
    ignore("the batched admission read failed: REST reads the issue and PR", e);
    return null;
  }
  const raw = repo?.issue;
  if (!raw || (raw.blockedBy?.totalCount ?? 0) > (raw.blockedBy?.nodes?.length ?? 0)) return null;
  const issue = { ...normalizeIssue(raw, { withType: false }), state: String(raw.state).toLowerCase() };
  // normalizeIssue reads missing comments as an empty list: leave `items` unset unless the whole thread came.
  if (!withItems || !issue.complete) delete issue.items;
  delete issue.complete;
  return { issue, pr: livePrOf(repo, withPr), states: new Map((raw.blockedBy?.nodes || []).map((b) => [b.number, b.state === "OPEN"])), remoteCompleted: withCompleted ? extractRemoteCompleted(repo) : undefined };
}

// Whether each issue number is open, in one GraphQL query (a PR counts open only while OPEN). A number GitHub does not
// know, or any error, leaves the entry out: the caller treats it as unknown.
function openStates(gh, numbers) {
  const out = new Map();
  if (!numbers.length || typeof gh.graphql !== "function") return out;
  try {
    const repo = gh.graphql(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${numbers.map((n) => `n${n}:issueOrPullRequest(number:${Number(n)}){... on Issue{state} ... on PullRequest{state}}`).join(" ")}}}`).repository;
    for (const n of numbers) if (repo?.[`n${n}`]?.state) out.set(n, repo[`n${n}`].state === "OPEN");
  } catch (e) {
    ignore("the batched dependency read failed: each dependency is read on its own", e);
  }
  return out;
}

// The dependencies that are open (or unknown: never start work on a dependency we could not check). `known` holds the
// native blockers' states that came with the issue; one query answers the body's other references.
function openDependencies(gh, deps, known) {
  const asked = openStates(gh, deps.filter((n) => !known.has(n)));
  const isOpen = (n) => {
    try {
      return known.get(n) ?? asked.get(n) ?? gh.json("api", `repos/{owner}/{repo}/issues/${n}`)?.state === "open";
    } catch {
      return true;
    }
  };
  return new Set(deps.filter(isOpen));
}

// Everything admit() needs. config is the effective config, dir the state directory (run registry), store the
// ConfigStore (runtime layer). opts: { gh, job, now, issue,
// openIssues, providerStatus }. ctx.plan is the plan gate's input (plan.mjs planState, plus `split`) for a new
// implementer, null otherwise.
export function gatherAdmitContext(config, dir, { state = filesState(dir), store = null, gh = null, job = {}, now = Date.now(), issue = undefined, pr = undefined, openIssues = undefined, parked = undefined, requireParked = false, providerStatus = null, skillsDrift = [], completedDuplicate = undefined, duplicateChecker = null } = {}) {
  const runs = listRuns(state);
  const activeRuns = runs.filter(ownsTarget).map((r) => ({ role: r.role, ref: refOf(r), pr: reviewerPrOf(r), run: r.run, slot: reviewerSlotOf(r), head: reviewerHeadOf(r), cause: r.startedBy?.cause ?? null }));
  // The providers the other reviewers of the job's PR use: live runs, and queued jobs with a fixed provider.
  const reviewerProviders = job.role === "reviewer" && job.pr
    ? [
        ...runs.filter((r) => ownsTarget(r) && r.role === "reviewer" && reviewerPrOf(r) === job.pr && r.provider).map((r) => ({ pr: job.pr, slot: reviewerSlotOf(r), provider: r.provider })),
        ...readQueue(state).filter((e) => e.job?.role === "reviewer" && (e.job.pr ?? parseReviewCause(e.job.cause)?.pr) === job.pr && e.job.provider && !preferenceOf(e.job)).map((e) => ({ pr: job.pr, slot: e.job.review?.slot ?? parseReviewCause(e.job.cause)?.slot ?? null, provider: e.job.provider })),
      ]
    : [];
  const active = activeByRole(runs);
  // A bound session live in the backend with no live run is a busy implementer slot for every other job. The turn of
  // that same binding claims the session instead (capacityGates), unless it starts a new agent: a fresh session or an
  // approved replacement takes a slot like any other start.
  const mine = job.role === "implementer" && job.turn ? readBinding(state, job.issue) : null;
  const orphanTurn = Boolean(mine?.orphanLive && !mine.freshSession && !mine.replaceApproved && orphanSlots(state, runs).includes(job.issue));
  active.implementer = (active.implementer ?? 0) + orphanSlots(state, runs, job.issue).length;
  let prObj = pr;
  let iss = issue;
  // The live fallback: one query for the issue, its native blockers, the PR, and completed duplicates (see liveAdmitRead).
  let blockerOpen = new Map();
  let remoteCompleted = undefined;
  if (iss === undefined && gh && job.issue && typeof gh.graphql === "function") {
    const withPr = prObj === undefined && Boolean(job.pr);
    const withCompleted = isNewWork(job) && completedDuplicate === undefined && typeof duplicateChecker !== "function";
    const got = liveAdmitRead(gh, job, { withPr, withItems: job.role === "implementer" && isNewWork(job), withCompleted });
    if (got) {
      iss = got.issue;
      if (withPr && got.pr) prObj = got.pr;
      blockerOpen = got.states;
      remoteCompleted = got.remoteCompleted;
    }
  }
  if (prObj === undefined && gh && job.pr) {
    try {
      prObj = gh.json("api", `repos/{owner}/{repo}/pulls/${job.pr}`);
    } catch {
      prObj = null;
    }
  }
  const linkedIssue = job.issue ?? (prObj?.head?.ref && config.branchPrefix ? issueFromBranch(config.branchPrefix, prObj.head.ref) : null);
  if (iss === undefined && gh && linkedIssue) {
    try {
      iss = gh.json("api", `repos/{owner}/{repo}/issues/${linkedIssue}`);
    } catch {
      iss = null;
    }
  }
  let open = openIssues;
  if (open === undefined && gh && job.issue && STARTS_WORK.includes(job.role)) {
    // A live read (no snapshot): GitHub's native "blocked by" relation comes from its own endpoint.
    if (iss && !Array.isArray(iss.blockedBy)) {
      try {
        iss = { ...iss, blockedBy: (gh.json("api", `repos/{owner}/{repo}/issues/${job.issue}/dependencies/blocked_by`) || []).map((b) => b.number) };
      } catch (e) {
        ignore("the blocked_by endpoint is unavailable: only the body's Depends on lines count", e);
      }
    }
    const deps = dependenciesOf(iss, config.dependsPattern, job.issue);
    open = openDependencies(gh, deps, blockerOpen);
  }
  // The parked-epic lookup: the caller's (the tick passes its snapshot's), else a live read of the open issues for new
  // work. A failed read leaves it unknown, which the gate reports.
  let parkedUnknown = false;
  // `requireParked` (a tick that has no snapshot): with no reader either, eligibility is unknown too.
  if (parked === undefined && job.issue && startsParkable(job) && (requireParked || gh)) {
    try {
      if (typeof gh?.openIssues !== "function") {
        if (requireParked) throw new Error("no open-issue reader");
      } else parked = parkedWork(gh.openIssues());
    } catch {
      parkedUnknown = true;
    }
  }
  // The plan gate's input, for a new implementer: the issue with its comments (the snapshot's items, else read live).
  let plan = null;
  if (job.role === "implementer" && isNewWork(job) && iss) {
    let withItems = iss;
    if (!Array.isArray(iss.items) && gh && job.issue) {
      try {
        withItems = { ...withItems, number: withItems.number ?? job.issue, items: gh.issueItems(job.issue) };
      } catch (e) {
        ignore("the issue's comments cannot be read: the plan is judged without them", e);
      }
    }
    if (withItems.lastEditedAt === undefined && gh && withItems.node_id) {
      try {
        const node = gh.json(
          "api", "graphql",
          "-f", "query=query($id:ID!){node(id:$id){... on Issue{lastEditedAt editor{__typename login}}}}",
          "-f", `id=${withItems.node_id}`,
        )?.data?.node;
        if (node) {
          const ed = node.editor;
          const editorBot = ed?.__typename === "Bot";
          const editor = ed ? (editorBot && !/\[bot\]$/.test(ed.login) ? `${ed.login}[bot]` : ed.login) : null;
          withItems = { ...withItems, lastEditedAt: node.lastEditedAt ?? null, editor, editorBot };
        }
      } catch (e) {
        ignore("the issue's lastEditedAt cannot be read: the plan is judged without body-edit info", e);
      }
    }
    const st = planState({ ...withItems, number: withItems.number ?? job.issue }, config);
    plan = st.ok ? { ...st, split: isSplit(st.plan, config), browser: needsBrowser(st.plan, config) } : st;
  }
  const openDecision = job.issue
    ? openDecisions(state).find((d) => ["ask", "stalled"].includes(d.kind) && !String(d.target).startsWith("pr-") && d.ref?.issue === job.issue) ?? null
    : null;
  const pendingPause = job.issue
    ? readWorks(state).find((w) => (w.action === "pause" || w.action === "close") && w.issue === job.issue) ?? null
    : null;
  let duplicate = completedDuplicate;
  if (duplicate === undefined && isNewWork(job) && job.issue && iss && !openDecision) {
    const candidate = { ...iss, number: iss.number ?? job.issue };
    duplicate = typeof duplicateChecker === "function"
      ? duplicateChecker(candidate)
      : findCompletedDuplicate({ issue: candidate, state, gh: remoteCompleted !== undefined ? null : gh, remote: remoteCompleted });
  }
  return {
    config, now, runs, activeRuns, reviewerProviders, implementerProvider: reviewerAvoid(state, job), active, orphanTurn, bound: new Set(listBindings(state).map((b) => b.issue)),
    activeBound: new Set(activeBindings(state, runs).map((b) => b.issue)), plan, openDecision, pendingPause,
    completedDuplicate: duplicate ?? null,
    ...runtimeGates(store, { issue: iss && job.issue ? { ...iss, number: iss.number ?? job.issue } : null }),
    issue: iss ?? null, pr: prObj ?? null, openIssues: open ?? null,
    parked: parked ?? null, parkedUnknown,
    providerStatus, usage: balancing(config, job.role) ? readUsage(dir) : null,
    skillsDrift: Array.isArray(skillsDrift) ? skillsDrift : [],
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
