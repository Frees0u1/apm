// Repeated-denial rule-gap detection: when the broker denies the same role the
// same safe normalized shape at least permissions.repeatedDenials.threshold times
// within permissions.repeatedDenials.window, open one deduplicated maintainer-only
// rule-gap decision card with Allow and Ignore.
import { grantCovers } from "../config/store.mjs";
import { grantPatternForShape } from "../denial-shape.mjs";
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
const isGapDenial = (ev) => ev?.tier !== 0 && isGapRule(ev?.rule);

// The time an answer counts from: when the engine applied it, else when the maintainer gave it.
const answerMs = (d) => Date.parse(d.answer?.applied?.at || d.answer?.at || "") || 0;
const isIgnore = (d) => [d.answer?.option, d.answer?.applied?.what].some((v) => String(v ?? "").toLowerCase() === "ignore");

export function openRuleGapDecisions(engine, now = engine.now()) {
  const cfg = engine.config?.permissions?.repeatedDenials ?? {};
  const threshold = Number.isInteger(cfg.threshold) && cfg.threshold >= 1 ? cfg.threshold : 2;
  const windowSpec = cfg.window === undefined ? "24h" : cfg.window;
  if (windowSpec === null) return [];
  const windowMs = durationMs(windowSpec);
  if (!windowMs || windowMs <= 0) return [];

  const state = engineState(engine);
  // Only an allow covers a gap: an ask or deny entry for the shape is no grant.
  const grants = (engine.store?.localPermissions?.() ?? engine.store?.grants?.() ?? []).filter((g) => (g.decision ?? "allow") === "allow");
  const coveredUnscoped = (role, shape) => grants.some((g) => !g.provider && grantCovers(g, role, shape));
  const coveredForEvent = (role, shape, provider) =>
    grants.some((g) => (!g.provider || (Boolean(provider) && g.provider === provider)) && grantCovers(g, role, shape));

  // Dismiss any open rule-gap card whose (role, shape) is now covered by an active unscoped grant.
  dismissDecisions(
    state,
    (d) => d.kind === "rule-gap" && Boolean(d.context?.role && d.context?.shape) && coveredUnscoped(d.context.role, d.context.shape),
    "grant-added",
    now,
  );
  // Dismiss any open card a deliberate deny opened before this rule (for example `rule:read-outside`).
  dismissDecisions(state, (d) => d.kind === "rule-gap" && !isGapRule(d.context?.rule), "not-a-gap", now);

  const since = now - windowMs;
  const events = state.events.read({ kind: "permission", since });
  const seenReq = new Set();
  const groups = new Map();

  for (const e of events) {
    if (e.decision !== "deny") continue;
    if (e.request) {
      const reqKey = `${e.run ?? e.agentId ?? "none"}:${e.request}`;
      if (seenReq.has(reqKey)) continue;
      seenReq.add(reqKey);
    }
    if (!e.role || !e.subject) continue;
    if (!isGapDenial(e)) continue;
    const pattern = grantPatternForShape(e.subject);
    if (!pattern) continue;
    const pairKey = `${e.role}\0${e.subject}`;
    let g = groups.get(pairKey);
    if (!g) {
      g = { role: e.role, shape: e.subject, pattern, events: [] };
      groups.set(pairKey, g);
    }
    g.events.push(e);
  }

  // The latest answer per key, applied or not yet applied (a tick between the answer and the apply must not reopen it).
  const priorByKey = new Map();
  for (const d of allDecisions(state)) {
    if (d.kind !== "rule-gap" || (d.status !== "answered" && d.status !== "applied")) continue;
    const ms = answerMs(d);
    const prev = priorByKey.get(d.key);
    if (!prev || ms > prev.ms) priorByKey.set(d.key, { ms, decision: d });
  }

  const opened = [];
  for (const { role, shape, pattern, events: groupEvents } of groups.values()) {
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
      question: `Denied ${eligible.length} times in the last ${windowSpec} (${latestRule}). Allow \`${pattern}\`?`,
      questionMsg: {
        key: "kit.decision.ruleGap.question",
        vars: { count: eligible.length, window: String(windowSpec), rule: String(latestRule), pattern: String(pattern) },
      },
      options: [
        { id: "allow", label: "Allow", labelMsg: { key: "kit.decision.ruleGap.allow.label" }, effect: "Add this permission grant", effectMsg: { key: "kit.decision.ruleGap.allow.effect" } },
        { id: "ignore", label: "Ignore", labelMsg: { key: "kit.decision.ruleGap.ignore.label" }, effect: "Close; do not ask again for this shape", effectMsg: { key: "kit.decision.ruleGap.ignore.effect" } },
      ],
      context: { role, shape, pattern, count: eligible.length, rule: latestRule, windowMs },
    }, now);
    if (created) opened.push(decision.id);
  }

  return opened;
}
