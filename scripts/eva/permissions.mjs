// Eva permission collector: derives the permission measures from one delivery snapshot's `permissionEvents`, `runs`
// and `decisions`. Each measure has a numerator, a denominator, coverage and exclusions, and one dimension table
// splits it by provider, role and provider x role. A count that is unknown is null, never 0.
// Pure and offline: it imports no engine code, reads no file and makes no network call.
import { median, p90 } from "./intervention.mjs";
import { parseInstant } from "./snapshot.mjs";

export const DETECTOR_ID = "permissions";
export const DETECTOR_VERSION = "1.0";
export const TOP_N = 10;
export const BLIND_SPOT = "Calls that a provider's compiled rules allow never reach the broker, so the event log and these measures do not count them.";

const UNKNOWN = "unknown";

// The splits of every measure. A later dimension (an experiment arm) is one more entry here.
export const DIMENSIONS = [
  { id: "provider", key: (a) => a.provider },
  { id: "role", key: (a) => a.role },
  { id: "providerRole", key: (a) => `${a.provider}/${a.role}` },
];

const SETTLERS = ["maintainer", "supervisor", "grant", "broker", "paseo", "dismissed", "other", "open"];
const DENIAL_CLASSES = ["invariant", "rule", "manifest", "policy", "needs", "other"];
const RULE_GAP_OUTCOMES = ["allow", "ignore", "dismissed", "open", "other"];
const DISMISSED = new Set(["vanished", "archived", "covered"]);

const posInt = (v) => (Number.isSafeInteger(v) && v > 0 ? v : null);
// A denominator of nothing is unknown: null, never 0.
const den = (n) => (n > 0 ? n : null);
const rate = (n, d) => (d ? n / d : null);
const zeros = (keys) => Object.fromEntries(keys.map((k) => [k, 0]));
const ratesOf = (counts, d) => Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, rate(n, d)]));
const count = (list, pred) => list.reduce((n, x) => n + (pred(x) ? 1 : 0), 0);
const sum = (values) => values.reduce((n, v) => n + v, 0);
const byText = (a, b) => Number(a > b) - Number(a < b);
const runAttr = (r) => ({ provider: r?.provider ?? UNKNOWN, role: r?.role ?? UNKNOWN });
const pick = (list, sel) => list.filter((x) => sel(x.attr));
const attrsOf = (...lists) => lists.flat().map((x) => x.attr);
const isDecision = (ev) => ev.kind === "permission" && !ev.again;
// An ask is one pending broker decision, keyed by (run, request): the same request id can occur in two runs.
const askKey = (ev) => (typeof ev.request === "string" ? `${ev.run ?? ""}\0${ev.request}` : null);

function coverageOf(facts) {
  return {
    records: facts.length,
    unknownProvider: count(facts, (f) => f.attr.provider === UNKNOWN),
    unknownRole: count(facts, (f) => f.attr.role === UNKNOWN),
  };
}

// The measure for all records, plus the same measure for each value of each dimension in DIMENSIONS.
// `attrs` lists the attributions the measure saw; `compute(sel)` measures the records whose attribution passes `sel`.
function sliced(attrs, compute) {
  const out = compute(() => true);
  out.by = {};
  for (const dim of DIMENSIONS) {
    const values = [...new Set(attrs.map(dim.key))].sort();
    out.by[dim.id] = Object.fromEntries(values.map((v) => [v, compute((a) => dim.key(a) === v)]));
  }
  return out;
}

function topOf(values, field) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()]
    .sort(([a, n], [b, m]) => m - n || byText(a, b))
    .slice(0, TOP_N)
    .map(([v, n]) => ({ [field]: v, count: n }));
}

function denialClass(ev) {
  if (ev.tier === 0 || ev.ruleClass === "invariant") return "invariant";
  return DENIAL_CLASSES.includes(ev.ruleClass) ? ev.ruleClass : "other";
}

// Who settled an ask. The engine logs the maintainer's answer to a supervisor ask with no run and no resolution (the
// supervisor target takes only maintainer answers). An `again` approve follows a grant added later; an `again` deny is a
// later broker pass that now denies the request.
function settlerOf(ev) {
  if (ev.kind === "permission.answer") {
    if (ev.resolutionClass === "maintainer" || ev.resolutionClass === "supervisor") return ev.resolutionClass;
    return ev.run == null && ev.resolutionClass == null ? "maintainer" : "other";
  }
  if (ev.kind === "permission" && ev.again) return ev.decision === "approve" ? "grant" : "broker";
  if (ev.kind === "permission.resolved") {
    if (ev.resolutionClass === "paseo") return "paseo";
    return DISMISSED.has(ev.resolutionClass) ? "dismissed" : "other";
  }
  return null; // a pending decision or a timeout settles nothing
}

function ruleGapOutcome(d) {
  if (d.status === "answered" || d.status === "applied") {
    const option = String(d.answer?.option ?? "").toLowerCase();
    return option === "allow" || option === "ignore" ? option : "other";
  }
  if (d.status === "dismissed" || d.status === "superseded") return "dismissed";
  return d.status == null || d.status === "open" ? "open" : "other";
}

// Role and provider of an event: its own, else its run record's, else its ask's. An event with no run is the supervisor's.
function attributionOf(ev, run, ask) {
  return {
    provider: ev.provider ?? run?.provider ?? ask?.provider ?? UNKNOWN,
    role: ev.run == null ? "supervisor" : ev.role ?? run?.role ?? ask?.role ?? UNKNOWN,
  };
}

// Reads the snapshot under the budget and keeps the window's events and runs, each event with its attribution.
function prepare(snapshot, take) {
  if (!snapshot || typeof snapshot !== "object") throw new Error("a snapshot is required");
  const since = parseInstant(snapshot.window?.since);
  const until = parseInstant(snapshot.window?.until ?? snapshot.cutoff);
  if (since == null || until == null || since >= until) throw new Error("snapshot window must have valid since < until");
  const inWindow = (ms) => ms != null && ms >= since && ms < until;
  const read = (list) => {
    const out = [];
    for (const x of Array.isArray(list) ? list : []) {
      if (take && !take()) break;
      if (x && typeof x === "object") out.push(x);
    }
    return out;
  };
  const runs = read(snapshot.runs).filter((r) => typeof r.run === "string");
  const events = read(snapshot.permissionEvents)
    .map((ev) => ({ ev, atMs: parseInstant(ev.at) }))
    .filter((x) => inWindow(x.atMs))
    .sort((a, b) => a.atMs - b.atMs);
  const decisions = read(snapshot.decisions);

  const runsById = new Map(runs.map((r) => [r.run, r]));
  const windowRuns = runs.filter((r) => inWindow(parseInstant(r.times?.admitted)));
  const firstPending = new Map();
  for (const { ev } of events) {
    const key = askKey(ev);
    if (isDecision(ev) && ev.decision === "pending" && key && !firstPending.has(key)) firstPending.set(key, ev);
  }
  const facts = events.map(({ ev, atMs }) => {
    const run = ev.run != null ? runsById.get(ev.run) : null;
    return { ev, atMs, issue: posInt(ev.issue) ?? posInt(run?.ref?.issue), attr: attributionOf(ev, run, firstPending.get(askKey(ev))) };
  });
  const decs = facts.filter((f) => isDecision(f.ev));
  return {
    since,
    until,
    inWindow,
    decisions,
    windowRuns,
    windowRunIds: new Set(windowRuns.map((r) => r.run)),
    admittedSet: new Set(windowRuns.map((r) => posInt(r.ref?.issue)).filter(Boolean)),
    facts,
    decs,
    agains: facts.filter((f) => f.ev.kind === "permission" && f.ev.again),
    denials: decs.filter((f) => f.ev.decision === "deny"),
    pendings: decs.filter((f) => f.ev.decision === "pending"),
  };
}

// 1. Volume: broker decisions per run of the window, and per admitted issue overall.
function volumeOf(c) {
  const volume = sliced([...attrsOf(c.decs), ...c.windowRuns.map(runAttr)], (sel) => {
    const d = pick(c.decs, sel);
    const noRun = count(d, (f) => f.ev.run == null);
    const runNotInWindow = count(d, (f) => f.ev.run != null && !c.windowRunIds.has(f.ev.run));
    const numerator = d.length - noRun - runNotInWindow;
    const denominator = den(count(c.windowRuns, (r) => sel(runAttr(r))));
    return {
      numerator,
      denominator,
      perRun: rate(numerator, denominator),
      decisions: d.length,
      coverage: coverageOf(d),
      exclusions: { noRun, runNotInWindow, again: pick(c.agains, sel).length },
    };
  });
  const inAdmitted = count(c.decs, (f) => f.issue != null && c.admittedSet.has(f.issue));
  const denominator = den(c.admittedSet.size);
  volume.perAdmittedIssue = {
    numerator: inAdmitted,
    denominator,
    rate: rate(inAdmitted, denominator),
    coverage: coverageOf(c.decs),
    exclusions: { notAdmitted: c.decs.length - inAdmitted },
  };
  return volume;
}

// 2. Outcome rates: the share of decisions approved, denied and pending (asked).
function outcomesOf(c) {
  return sliced(attrsOf(c.decs), (sel) => {
    const d = pick(c.decs, sel);
    const numerator = zeros(["approve", "deny", "pending"]);
    for (const f of d) if (Object.hasOwn(numerator, f.ev.decision)) numerator[f.ev.decision]++;
    const total = sum(Object.values(numerator));
    const denominator = den(total);
    return {
      numerator,
      denominator,
      rates: ratesOf(numerator, denominator),
      coverage: coverageOf(d),
      exclusions: { otherDecision: d.length - total, again: pick(c.agains, sel).length },
    };
  });
}

// The asks of the window, each with who settled it first and its wait. A timeout alone leaves an ask open. A settlement
// with no `waitMs` (the maintainer's answer to a supervisor ask) waited from the ask's event to the settling event.
function collectAsks(facts) {
  const asks = new Map();
  const noRequest = [];
  const unmatched = [];
  for (const f of facts) {
    const key = askKey(f.ev);
    if (isDecision(f.ev) && f.ev.decision === "pending") {
      if (!key) noRequest.push(f);
      else if (!asks.has(key)) asks.set(key, { attr: f.attr, run: f.ev.run, atMs: f.atMs, settledBy: null, waitMs: null });
      continue;
    }
    const settler = settlerOf(f.ev);
    if (!settler) continue;
    const ask = key ? asks.get(key) : null;
    if (!ask) unmatched.push(f);
    else if (!ask.settledBy) Object.assign(ask, { settledBy: settler, waitMs: f.ev.waitMs ?? f.atMs - ask.atMs });
  }
  return { asks: [...asks.values()], noRequest, unmatched };
}

// The run time of each window run: from its start (else its admission) to its end; null for a run with no end.
function runSpans(windowRuns) {
  return windowRuns.map((r) => {
    const start = parseInstant(r.times?.started) ?? parseInstant(r.times?.admitted);
    const end = parseInstant(r.times?.ended);
    return { r, ms: end != null && end >= start ? end - start : null };
  });
}

// 3. Asks: who settled each ask, the wait median and p90, and the share of run time spent waiting.
function asksOf(c) {
  const { asks, noRequest, unmatched } = collectAsks(c.facts);
  const spansAll = runSpans(c.windowRuns);
  return sliced([...attrsOf(asks, noRequest, unmatched), ...c.windowRuns.map(runAttr)], (sel) => {
    const a = pick(asks, sel);
    const numerator = zeros(SETTLERS);
    for (const x of a) numerator[x.settledBy ?? "open"]++;
    const denominator = den(a.length);
    const waits = a.filter((x) => x.waitMs != null).map((x) => x.waitMs);
    const spans = spansAll.filter((s) => sel(runAttr(s.r)));
    const ended = spans.filter((s) => s.ms != null);
    const endedIds = new Set(ended.map((s) => s.r.run));
    const inEnded = a.filter((x) => x.waitMs != null && endedIds.has(x.run));
    const waited = sum(inEnded.map((x) => x.waitMs));
    const runMs = den(sum(ended.map((s) => s.ms)));
    return {
      numerator,
      denominator,
      rates: ratesOf(numerator, denominator),
      waitMs: { count: waits.length, median: median(waits), p90: p90(waits) },
      waitingShare: {
        numerator: waited,
        denominator: runMs,
        rate: rate(waited, runMs),
        // An ask with a wait whose run is not an ended run of the window (or that has no run) is left out and counted.
        exclusions: { runsWithoutEnd: spans.length - ended.length, asksOutsideEndedRuns: waits.length - inEnded.length },
      },
      coverage: coverageOf(a),
      exclusions: { noRequest: pick(noRequest, sel).length, unmatchedSettlements: pick(unmatched, sel).length, noWaitMs: a.length - waits.length },
    };
  });
}

// 4. Denials by class.
function denialsOf(c) {
  return sliced(attrsOf(c.denials), (sel) => {
    const d = pick(c.denials, sel);
    const numerator = zeros(DENIAL_CLASSES);
    for (const f of d) numerator[denialClass(f.ev)]++;
    const denominator = den(d.length);
    return {
      numerator,
      denominator,
      rates: ratesOf(numerator, denominator),
      coverage: coverageOf(d),
      exclusions: { again: count(pick(c.agains, sel), (f) => f.ev.decision === "deny") },
    };
  });
}

// 5. Deny compliance: the share of denials that the same run repeats later with the same shape. Every deny the agent
// receives counts, so an `again` deny (a later broker pass that denies a pending request) is a denial here too.
function complianceOf(c) {
  const denials = c.facts.filter((f) => f.ev.kind === "permission" && f.ev.decision === "deny");
  const eligible = (f) => f.ev.run != null && f.ev.shape != null;
  const repeatKey = (f) => `${f.ev.run}\0${f.ev.shape}`;
  const lastIndex = new Map();
  denials.forEach((f, i) => {
    if (eligible(f)) lastIndex.set(repeatKey(f), i);
  });
  const repeated = new Set(denials.filter((f, i) => eligible(f) && lastIndex.get(repeatKey(f)) > i));
  return sliced(attrsOf(denials), (sel) => {
    const d = pick(denials, sel);
    const e = d.filter(eligible);
    const numerator = count(e, (f) => repeated.has(f));
    const denominator = den(e.length);
    const repeatRate = rate(numerator, denominator);
    return {
      numerator,
      denominator,
      rate: repeatRate,
      compliance: repeatRate == null ? null : 1 - repeatRate,
      coverage: { ...coverageOf(d), again: count(d, (f) => f.ev.again) },
      exclusions: { nullShape: count(d, (f) => f.ev.shape == null), noRun: count(d, (f) => f.ev.run == null && f.ev.shape != null) },
    };
  });
}

// 6. Grants and rule gaps: answers that added a grant, and the rule-gap cards opened in the window with their answers.
// A rule-gap card names its role in its key (`rule-gap:<role>:<shape>`) and has no provider.
function grantsOf(c) {
  const answers = c.facts.filter((f) => f.ev.kind === "permission.answer");
  const allCards = c.decisions
    .filter((d) => d.kind === "rule-gap")
    .map((d) => ({
      inWindow: c.inWindow(parseInstant(d.at)),
      outcome: ruleGapOutcome(d),
      attr: { provider: UNKNOWN, role: /^rule-gap:([\w.-]+):/.exec(d.key ?? "")?.[1] ?? UNKNOWN },
    }));
  const cards = allCards.filter((x) => x.inWindow);
  return sliced(attrsOf(answers, cards), (sel) => {
    const a = pick(answers, sel);
    const g = pick(cards, sel);
    const outcomes = zeros(RULE_GAP_OUTCOMES);
    for (const x of g) outcomes[x.outcome]++;
    const granted = count(a, (f) => f.ev.grant === true);
    const denominator = { answers: den(a.length), ruleGaps: den(g.length) };
    return {
      numerator: { grants: granted, ...outcomes },
      denominator,
      rates: { grants: rate(granted, denominator.answers), ruleGapsAnswered: rate(outcomes.allow + outcomes.ignore, denominator.ruleGaps) },
      coverage: { ...coverageOf(a), ruleGaps: g.length, ruleGapsUnknownRole: count(g, (x) => x.attr.role === UNKNOWN) },
      exclusions: { ruleGapsOutsideWindow: count(pick(allCards, sel), (x) => !x.inWindow) },
    };
  });
}

// 7. Top shapes: the most asked rule keys and the most denied shapes, top TOP_N, shapes and rule keys only.
function topShapesOf(c) {
  return sliced(attrsOf(c.pendings, c.denials), (sel) => {
    const p = pick(c.pendings, sel);
    const d = pick(c.denials, sel);
    const asked = topOf(p.map((f) => f.ev.ruleKey).filter((k) => k != null), "ruleKey");
    const denied = topOf(d.map((f) => f.ev.shape).filter((s) => s != null), "shape");
    return {
      asked,
      denied,
      numerator: { asked: sum(asked.map((x) => x.count)), denied: sum(denied.map((x) => x.count)) },
      denominator: { asked: den(count(p, (f) => f.ev.ruleKey != null)), denied: den(count(d, (f) => f.ev.shape != null)) },
      coverage: coverageOf([...p, ...d]),
      exclusions: { askedNoRuleKey: count(p, (f) => f.ev.ruleKey == null), deniedNoShape: count(d, (f) => f.ev.shape == null) },
    };
  });
}

export function measurePermissions(snapshot, { take = null } = {}) {
  const c = prepare(snapshot, take);
  return {
    detector: { id: DETECTOR_ID, version: DETECTOR_VERSION },
    window: { since: new Date(c.since).toISOString(), until: new Date(c.until).toISOString() },
    input: { kind: snapshot.kind ?? "eva.snapshot", v: snapshot.v ?? 1, revision: snapshot.revision ?? null },
    blindSpot: BLIND_SPOT,
    dimensions: DIMENSIONS.map((d) => d.id),
    counts: { events: c.facts.length, windowRuns: c.windowRuns.length, admittedIssues: c.admittedSet.size },
    measures: {
      volume: volumeOf(c),
      outcomes: outcomesOf(c),
      asks: asksOf(c),
      denials: denialsOf(c),
      compliance: complianceOf(c),
      grants: grantsOf(c),
      topShapes: topShapesOf(c),
    },
  };
}

// Eva collector factory for scripts/eva/run.mjs (runCollectors).
export function permissionsCollector({ snapshot } = {}) {
  return {
    id: DETECTOR_ID,
    version: DETECTOR_VERSION,
    run(ctx) {
      return measurePermissions(snapshot, {
        take: () => {
          if (ctx.signal?.aborted) return false;
          return ctx.take();
        },
      });
    },
  };
}
