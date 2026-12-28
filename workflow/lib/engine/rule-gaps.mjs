import { covers } from "../broker-request.mjs";
import { roleRules } from "../config/permission-entries.mjs";
import { grantPatternForShape, sanitizeDenialText } from "../denial-shape.mjs";
import { proposalShape, proposalUnit } from "../proposal-shape.mjs";
import { firstRule } from "../rules.mjs";
import { FORBIDDEN_UNLESS_GRANTED } from "../policy.mjs";
import { durationMs } from "./asktimeout.mjs";
import { allDecisions, dismissDecisions, requestDecision } from "./decisions.mjs";
import { engineState } from "./state/index.mjs";

// A denial is a rule gap only when no rule chose it on purpose: nothing classified the command (`needs:`), or the
// role's policy lacks a capability that is not forbidden outright (`policy:<p>/no-<cap>`). The broker denies a cap in
// FORBIDDEN_UNLESS_GRANTED on purpose ("clearly forbidden", broker.mjs), like a kit or configured rule (`rule:`), the
// manifest (`manifest:`), a Tier 0 invariant (`invariant:`) and every other label. An allowlist: a deny label added
// later opens no card. stalled.mjs refuses an Allow on a card whose rule is no gap.
const POLICY_GAP = /^policy:[^/]+\/no-(.+)$/;
export function isGapRule(rule) {
  const r = String(rule ?? "");
  if (r.startsWith("needs:")) return true;
  const cap = POLICY_GAP.exec(r)?.[1];
  return Boolean(cap) && !FORBIDDEN_UNLESS_GRANTED.includes(cap);
}
const requestKey = (e) => e.request && JSON.stringify([e.run ?? e.agentId ?? null, e.request]);

function completeAnswer(event, prior) {
  if (!prior || prior.tier === 0 || prior.held || !isGapRule(prior.rule)) return null;
  return {
    ...event,
    role: event.role ?? prior.role,
    rule: event.rule ?? prior.rule,
    tier: event.tier ?? prior.tier,
    provider: event.provider ?? prior.provider,
  };
}

function gapProposal(e, once) {
  if (!e || !e.role || !e.subject || e.held || e.tier === 0 || !isGapRule(e.rule)) return null;
  if (![e.role, e.rule].every((s) => sanitizeDenialText(s, "") === s)) return null;
  return once ? proposalShape(e.subject, e.role) : { shape: e.subject, pattern: grantPatternForShape(e.subject) };
}

function collect(state, cfg, now, once, seen) {
  const defaultThreshold = once ? 3 : 2;
  const threshold = Number.isInteger(cfg.threshold) && cfg.threshold >= 1 ? cfg.threshold : defaultThreshold;
  const windowSpec = cfg.window === undefined ? "24h" : cfg.window;
  const windowMs = windowSpec && durationMs(windowSpec);
  if (!windowMs || windowMs <= 0) return [];
  const events = state.events.read({ kind: once ? "permission.answer" : "permission", since: now - windowMs });
  const groups = new Map();
  let legacy;
  for (const event of events) {
    if (once ? event.answer !== "once" : event.decision !== "deny") continue;
    if (once && event.resolution && !/^(maintainer|supervisor):once$/.test(event.resolution)) continue;
    const key = requestKey(event);
    if (key && seen.has(key)) continue;
    let e = event;
    if (once && (!e.role || !e.rule || e.tier == null)) {
      if (!key) continue;
      legacy ??= new Map(state.events.read({ kind: "permission" }).map((row) => [requestKey(row), row]));
      e = completeAnswer(event, legacy.get(key));
    }
    const proposal = gapProposal(e, once);
    if (!proposal?.pattern) continue;
    if (key) seen.add(key);
    const pair = JSON.stringify([e.role, proposal.shape]);
    if (!groups.has(pair)) groups.set(pair, { ...proposal, role: e.role, events: [], threshold, windowSpec, windowMs, once });
    groups.get(pair).events.push(e);
  }
  return [...groups.values()];
}

// The time an answer counts from: when the engine applied it, else when the maintainer gave it.
const answerMs = (d) => Date.parse(d.answer?.applied?.at || d.answer?.at || "") || 0;
const isIgnore = (d) => [d.answer?.option, d.answer?.applied?.what].some((v) => String(v ?? "").toLowerCase() === "ignore");

export function coverage(engine, now) {
  // Only an allow covers a gap: an ask or deny entry for the shape is no grant.
  const grants = (engine.store?.localPermissions?.() ?? engine.store?.grants?.() ?? []).filter((g) => (g.decision ?? "allow") === "allow");
  const coveredUnscoped = (role, shape) => grants.some((g) => !g.provider && covers(g, { role }, { ...proposalUnit(shape), subject: shape }))
    || firstRule(roleRules(engine.config, role, now), proposalUnit(shape))?.decision === "allow";
  const coveredForEvent = (role, shape, provider) =>
    grants.some((g) => (!g.provider || (Boolean(provider) && g.provider === provider)) && covers(g, { role, provider }, { ...proposalUnit(shape), subject: shape }));
  return { coveredUnscoped, coveredForEvent };
}

function priorAnswers(state) {
  // The latest answer per key, applied or not yet applied (a tick between the answer and the apply must not reopen it).
  const priorByKey = new Map();
  for (const d of allDecisions(state)) {
    if (d.kind !== "rule-gap" || (d.status !== "answered" && d.status !== "applied")) continue;
    const ms = answerMs(d);
    const prev = priorByKey.get(d.key);
    if (!prev || ms > prev.ms) priorByKey.set(d.key, { ms, decision: d });
  }

  return priorByKey;
}

export function openRuleGapDecisions(engine, now = engine.now()) {
  const state = engineState(engine);
  const cfg = engine.config?.permissions;
  const seen = new Set();
  const groups = [
    ...collect(state, cfg?.repeatedDenials ?? {}, now, false, seen),
    ...collect(state, cfg?.repeatedAllows ?? {}, now, true, seen),
  ];
  const { coveredUnscoped, coveredForEvent } = coverage(engine, now);
  // Dismiss any open rule-gap card whose (role, shape) is now covered by an active unscoped grant.
  dismissDecisions(
    state,
    (d) => d.kind === "rule-gap" && Boolean(d.context?.role && d.context?.shape) && coveredUnscoped(d.context.role, d.context.shape),
    "grant-added",
    now,
  );
  // Dismiss any open card a deliberate deny opened before this rule (for example `rule:read-outside`).
  dismissDecisions(state, (d) => d.kind === "rule-gap" && !isGapRule(d.context?.rule), "not-a-gap", now);
  const priorByKey = priorAnswers(state);
  const opened = [];
  for (const { role, shape, pattern, events: groupEvents, threshold, windowSpec, windowMs, once } of groups) {
    if (coveredUnscoped(role, shape)) continue;
    const key = `rule-gap:${role}:${shape}`;
    const prior = priorByKey.get(key);
    // Ignore holds while its decision record exists (retention prunes it after state.keepDays).
    if (prior && isIgnore(prior.decision)) continue;
    const afterMs = prior?.ms ?? 0;
    const eligible = groupEvents.filter((e) => (Date.parse(e.at || "") || 0) > afterMs && !coveredForEvent(role, shape, e.provider));
    if (eligible.length < threshold) continue;
    const latestRule = eligible[eligible.length - 1]?.rule ?? "unknown";
    const { created, decision } = requestDecision(state, {
      kind: "rule-gap",
      target: key,
      key,
      maintainerOnly: true,
      title: `${role}: ${shape}`,
      question: `${once ? "Allowed once" : "Denied"} ${eligible.length} times in the last ${windowSpec} (${latestRule}). Allow \`${pattern}\`?`,
      questionMsg: {
        key: once ? "kit.decision.ruleGap.once.question" : "kit.decision.ruleGap.question",
        vars: { count: eligible.length, window: String(windowSpec), rule: String(latestRule), pattern: String(pattern) },
      },
      options: [
        { id: "allow", label: "Allow", labelMsg: { key: "kit.decision.ruleGap.allow.label" }, effect: "Add this permission grant", effectMsg: { key: "kit.decision.ruleGap.allow.effect" } },
        { id: "ignore", label: "Ignore", labelMsg: { key: "kit.decision.ruleGap.ignore.label" }, effect: "Close; do not ask again for this shape", effectMsg: { key: "kit.decision.ruleGap.ignore.effect" } },
      ],
      context: { role, shape, pattern, count: eligible.length, rule: latestRule, windowMs, ...(once ? { source: "once" } : {}) },
    }, now);
    if (created) opened.push(decision.id);
  }

  return opened;
}
