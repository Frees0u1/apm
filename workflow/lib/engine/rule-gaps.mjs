// Repeated-denial rule-gap detection: when the broker denies the same role the
// same safe normalized shape at least permissions.repeatedDenials.threshold times
// within permissions.repeatedDenials.window, open one deduplicated maintainer-only
// rule-gap decision card with Allow and Ignore.
import { grantCovers } from "../config/store.mjs";
import { grantPatternForShape } from "../denial-shape.mjs";
import { durationMs } from "./asktimeout.mjs";
import { allDecisions, dismissDecisions, requestDecision } from "./decisions.mjs";
import { engineState } from "./state/index.mjs";

const isTier0Denial = (ev) => ev?.tier === 0 || String(ev?.rule ?? "").startsWith("invariant:");

export function openRuleGapDecisions(engine, now = engine.now()) {
  const cfg = engine.config?.permissions?.repeatedDenials ?? {};
  const threshold = Number.isInteger(cfg.threshold) && cfg.threshold >= 1 ? cfg.threshold : 2;
  const windowSpec = cfg.window === undefined ? "24h" : cfg.window;
  if (windowSpec === null) return [];
  const windowMs = durationMs(windowSpec);
  if (!windowMs || windowMs <= 0) return [];

  const state = engineState(engine);
  const grants = engine.store ? engine.store.grants() : [];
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
    if (isTier0Denial(e)) continue;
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

  const priorByKey = new Map();
  for (const d of allDecisions(state)) {
    if (d.kind !== "rule-gap" || d.status !== "applied") continue;
    const ms = Date.parse(d.appliedAt || d.closedAt || d.at || "") || 0;
    const prev = priorByKey.get(d.key);
    if (!prev || ms > prev.ms) priorByKey.set(d.key, { ms, decision: d });
  }

  const opened = [];
  for (const { role, shape, pattern, events: groupEvents } of groups.values()) {
    if (coveredUnscoped(role, shape)) continue;
    const key = `rule-gap:${role}:${shape}`;
    const prior = priorByKey.get(key);
    if (prior) {
      const wasIgnore = prior.decision.applied === "ignore" || prior.decision.answer?.option?.toLowerCase() === "ignore";
      if (wasIgnore && now - prior.ms < windowMs) continue;
    }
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
      question: `${role} was denied \`${shape}\` ${eligible.length} times in the last ${windowSpec} (${latestRule}). Allow \`${pattern}\` for ${role}?`,
      options: [
        { id: "allow", label: "Allow", effect: `Add a permission grant for ${role}: \`${pattern}\`` },
        { id: "ignore", label: "Ignore", effect: `Close and suppress reopening for ${windowSpec}` },
      ],
      context: { role, shape, pattern, count: eligible.length, rule: latestRule, windowMs },
    }, now);
    if (created) opened.push(decision.id);
  }

  return opened;
}
