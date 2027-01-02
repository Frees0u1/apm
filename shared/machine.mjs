// Pure machine-level decision classification, deduplication, and state aggregation helpers.
// Zero Node imports and no import.meta: shared by the board server, client, and tests.

// Preflight checks that belong to the machine, not to one repository.
const MACHINE_PREFLIGHT_EXACT = new Set(["engine.version", "paseo.version", "hooks.paths"]);

// True for machine-level preflight checks: engine.version, paseo.version, hooks.paths, and skills.*.
// Repository-only failures (policies, engine, state.version, orphans, github.quota, preflight.identity) return false.
export function isMachinePreflight(id) {
  if (typeof id !== "string" || !id) return false;
  if (MACHINE_PREFLIGHT_EXACT.has(id)) return true;
  return id.startsWith("skills.");
}

const MACHINE_TARGET_PREFIXES = ["provider-", "provider:", "host-", "host:", "machine-", "machine:"];
const MACHINE_TARGET_EXACT = new Set(["provider", "host", "machine"]);

function isMachineTarget(target) {
  if (typeof target !== "string" || !target) return false;
  if (MACHINE_TARGET_EXACT.has(target)) return true;
  return MACHINE_TARGET_PREFIXES.some((prefix) => target.startsWith(prefix));
}

function hasWorkRef(decision) {
  return decision?.ref?.issue != null || decision?.ref?.pr != null;
}

// True for machine-scoped decisions (provider, host, or machine targets) and for legacy quota or host-fault
// decisions without issue or PR references. False for repository-scoped targets and work decisions.
export function isMachineDecision(decision) {
  if (!decision || typeof decision !== "object") return false;
  if (isMachineTarget(decision.target)) return true;
  if ((decision.kind === "quota" || decision.kind === "host-fault") && !hasWorkRef(decision)) {
    if (!decision.target || (decision.kind === "host-fault" && decision.target === "repo")) return true;
  }
  return false;
}

function providerFromTarget(target) {
  if (typeof target !== "string") return null;
  if (target.startsWith("provider-")) return target.slice("provider-".length);
  if (target.startsWith("provider:")) return target.slice("provider:".length);
  return null;
}

function extractQuotaProvider(decision) {
  const fromVars = decision.questionMsg?.vars?.provider;
  if (typeof fromVars === "string" && fromVars) return fromVars;
  const fromTarget = providerFromTarget(decision.target);
  if (fromTarget) return fromTarget;
  if (typeof decision.question === "string") {
    const match = /^(\S+)\s+is at\b/.exec(decision.question);
    if (match) return match[1];
  }
  return "unknown";
}

function extractQuotaReset(decision) {
  const fromVars = decision.questionMsg?.vars?.until;
  if (typeof fromVars === "string" && fromVars) return fromVars;
  if (typeof decision.question === "string") {
    const match = /\breset\s+([^\s.,?]+)/.exec(decision.question);
    if (match) return match[1];
  }
  return "no-reset";
}

function extractQuotaKey(decision) {
  if (typeof decision.key === "string" && decision.key.startsWith("quota:")) {
    const match = /^quota:([^@]+)@(.+)$/.exec(decision.key);
    return match ? `quota:${match[1]}@${match[2]}` : decision.key;
  }
  return `quota:${extractQuotaProvider(decision)}@${extractQuotaReset(decision)}`;
}

function extractHostFaultCause(decision) {
  if (typeof decision.context?.cause === "string" && decision.context.cause) return decision.context.cause;
  if (decision.titleMsg?.key === "kit.decision.hostFault.title" || decision.title === "Paseo connection") {
    return "paseo-transport";
  }
  if (typeof decision.title === "string" && decision.title.trim()) {
    return decision.title.trim().toLowerCase().replace(/\s+/g, "-");
  }
  return "unknown";
}

function extractHostFaultKey(decision) {
  if (typeof decision.key === "string" && decision.key.startsWith("host-fault:")) {
    const match = /^host-fault:([^@]+)/.exec(decision.key);
    if (match && match[1]) return `host-fault:${match[1]}`;
  }
  return `host-fault:${extractHostFaultCause(decision)}`;
}

// Collapses identical quota cards (by provider and reset time) and host-fault cards (by cause) across repositories.
export function machineDecisionKey(decision) {
  if (!decision || typeof decision !== "object") return "machine:unknown";
  if (decision.kind === "quota" || (typeof decision.key === "string" && decision.key.startsWith("quota:"))) {
    return extractQuotaKey(decision);
  }
  if (decision.kind === "host-fault" || (typeof decision.key === "string" && decision.key.startsWith("host-fault:"))) {
    return extractHostFaultKey(decision);
  }
  if (typeof decision.key === "string" && decision.key) {
    if (typeof decision.target === "string" && decision.target) {
      return decision.key.startsWith(`${decision.target}:`) ? decision.key : `${decision.target}:${decision.key}`;
    }
    return decision.key;
  }
  return `${decision.kind || "machine"}:${decision.target || decision.id || "unknown"}`;
}

// Counts open machine decisions plus actionable machine health items.
export function machineBadgeCount(state) {
  const decisions = Array.isArray(state?.decisions) ? state.decisions.length : 0;
  const healthItems = Array.isArray(state?.health?.items)
    ? state.health.items.filter((item) => Boolean(item?.actionable)).length
    : 0;
  return decisions + healthItems;
}

function newerByAt(current, candidate) {
  if (!candidate) return current;
  if (!current) return candidate;
  const curAt = Date.parse(current.at ?? "");
  const nextAt = Date.parse(candidate.at ?? "");
  if (Number.isFinite(nextAt) && (!Number.isFinite(curAt) || nextAt > curAt)) return candidate;
  return current;
}

function baseProviderOf(provider) {
  if (typeof provider !== "string" || !provider) return "";
  const colon = provider.indexOf(":");
  return colon === -1 ? provider : provider.slice(0, colon);
}

// A person's pause with no expiry (0) outranks a person's timed pause (1), which outranks the engine's quota pause (2).
// Keep in step with `pauseRank` and `pauseOutranks` in provider-pause.ts.
function pauseRank(e) {
  if (e.by === "engine" && String(e.reason ?? "").startsWith("quota:")) return 2;
  return typeof e.until === "string" && e.until ? 1 : 0;
}

// Whether `a` replaces the held pause `b`: a lower rank wins, and of two timed pauses of a person the later expiry wins.
function pauseOutranks(a, b) {
  const [ra, rb] = [pauseRank(a), pauseRank(b)];
  return ra < rb || (ra === 1 && rb === 1 && Date.parse(a.until) > Date.parse(b.until));
}

function addActivePause(map, entry) {
  if (entry?.kind !== "pause" || entry.expired || typeof entry.provider !== "string" || !entry.provider) return;
  const held = map.get(entry.provider);
  if (!held || pauseOutranks(entry, held)) map.set(entry.provider, entry);
}

function repoPausesOf(r) {
  const map = new Map();
  if (Array.isArray(r.runtime)) {
    for (const entry of r.runtime) addActivePause(map, entry);
    return map;
  }
  if (Array.isArray(r.panel?.runtime)) {
    for (const entry of r.panel.runtime) addActivePause(map, entry);
  }
  if (Array.isArray(r.panel?.providers)) {
    for (const p of r.panel.providers) addActivePause(map, p?.pause);
  }
  return map;
}

function sortProviderPauses(baseName, entries) {
  return [...entries].sort((a, b) => {
    if (a.provider === baseName && b.provider !== baseName) return -1;
    if (b.provider === baseName && a.provider !== baseName) return 1;
    return a.provider.localeCompare(b.provider);
  });
}

function hasGoodQuota(quota) {
  return Boolean(quota && !quota.error && Array.isArray(quota.windows) && quota.windows.length > 0);
}

function appendUnique(list, seen, values, keyOf) {
  for (const item of values ?? []) {
    const key = keyOf ? keyOf(item) : item;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(item);
  }
}

function mergeProviderInto(acc, p, repo) {
  acc.allowed ||= Boolean(p.allowed);
  if (!acc.repos.includes(repo)) acc.repos.push(repo);
  appendUnique(acc.targets, acc.targetSet, p.targets);
  appendUnique(acc.running, acc.runningSet, p.running, (run) => run.run);
  // A queued entry's id (`queue:#<issue>`) is unique in its repository only, so the key holds the repository.
  appendUnique(acc.waiting, acc.waitingSet, p.waiting, (w) => `${repo}\0${w.run}`);
  if (p.quota && (!acc.quota || (hasGoodQuota(p.quota) && !hasGoodQuota(acc.quota)))) {
    acc.quota = p.quota;
  }
  if (p.status && (!acc.status || (acc.status.available && !p.status.available))) {
    acc.status = p.status;
  }
  // settings.yml is machine-wide: the first repository that reports a card key gives its thresholds.
  if (p.thresholds) acc.thresholds = { ...p.thresholds, ...acc.thresholds };
}

function mergeProvidersAndPauses(repos) {
  const byName = new Map();
  const allPauses = new Map();
  const pausedReposByBase = new Map();
  for (const r of repos) {
    const repoPauses = repoPausesOf(r);
    for (const [provider, entry] of repoPauses) {
      const held = allPauses.get(provider);
      if (!held || pauseOutranks(entry, held)) allPauses.set(provider, entry);
      const base = baseProviderOf(provider);
      if (base) {
        let list = pausedReposByBase.get(base);
        if (!list) {
          list = [];
          pausedReposByBase.set(base, list);
        }
        if (!list.includes(r.repo)) list.push(r.repo);
      }
    }
    const providers = Array.isArray(r.panel?.providers) ? r.panel.providers : [];
    for (const p of providers) {
      if (!p?.name) continue;
      let acc = byName.get(p.name);
      if (!acc) {
        acc = {
          name: p.name,
          allowed: false,
          targets: [],
          targetSet: new Set(),
          running: [],
          runningSet: new Set(),
          waiting: [],
          waitingSet: new Set(),
          quota: null,
          status: null,
          thresholds: null,
          repos: [],
        };
        byName.set(p.name, acc);
      }
      mergeProviderInto(acc, p, r.repo);
    }
  }
  const pauses = [...allPauses.values()].sort((a, b) => a.provider.localeCompare(b.provider));
  const providers = [...byName.values()].map((acc) => {
    const matched = pauses.filter((entry) => baseProviderOf(entry.provider) === acc.name);
    const providerPauses = sortProviderPauses(acc.name, matched);
    const pausedRepos = pausedReposByBase.get(acc.name) ?? [];
    return {
      name: acc.name,
      allowed: acc.allowed,
      ...(acc.targets.length ? { targets: acc.targets } : {}),
      running: acc.running,
      ...(acc.waiting.length ? { waiting: acc.waiting } : {}),
      pause: providerPauses[0] ?? null,
      pauses: providerPauses,
      quota: acc.quota,
      status: acc.status,
      ...(acc.thresholds ? { thresholds: acc.thresholds } : {}),
      repos: acc.repos,
      pausedRepos,
      allPaused: acc.repos.length > 0 && acc.repos.every((repo) => pausedRepos.includes(repo)),
    };
  });
  return { providers, pauses };
}

function mergeDecisions(repos) {
  const byKey = new Map();
  for (const r of repos) {
    for (const d of Array.isArray(r.decisions) ? r.decisions : []) {
      if (!isMachineDecision(d)) continue;
      const key = machineDecisionKey(d);
      let entry = byKey.get(key);
      if (!entry) {
        entry = { key, decision: d, repos: [], at: d.at };
        byKey.set(key, entry);
      }
      if (!entry.repos.some((ref) => ref.repo === r.repo && ref.id === d.id)) {
        entry.repos.push({ repo: r.repo, id: d.id });
      }
      const curAt = Date.parse(entry.at ?? "");
      const nextAt = Date.parse(d.at ?? "");
      if (Number.isFinite(nextAt) && (!Number.isFinite(curAt) || nextAt < curAt)) {
        entry.at = d.at;
        entry.decision = d;
      }
    }
  }
  return [...byKey.values()].sort((a, b) => {
    const tA = Date.parse(a.at ?? "");
    const tB = Date.parse(b.at ?? "");
    if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) return tB - tA;
    return a.key.localeCompare(b.key);
  });
}

function mergePreflightCheck(preflightMap, check, repo) {
  const prev = preflightMap.get(check.id);
  if (!prev) {
    preflightMap.set(check.id, {
      id: check.id,
      level: check.level,
      detail: check.detail,
      fix: check.fix ?? null,
      command: check.command ?? null,
      repos: [repo],
    });
    return;
  }
  if (!prev.repos.includes(repo)) prev.repos.push(repo);
  const incomingError = check.level === "fail" || check.level === "error";
  const prevError = prev.level === "fail" || prev.level === "error";
  if (incomingError && !prevError) {
    prev.level = check.level;
    prev.detail = check.detail;
    prev.fix = check.fix ?? null;
    prev.command = check.command ?? null;
  }
}

function summarizeRepo(r) {
  const panel = r.panel ?? null;
  const alerts = Array.isArray(panel?.alerts) ? panel.alerts : [];
  const stale = Boolean(panel?.stale) || alerts.some((a) => a.kind === "stale");
  return {
    repo: r.repo,
    checkout: r.host?.checkout ?? null,
    running: Boolean(r.host?.running),
    lastTick: r.host?.lastTick ?? null,
    error: r.error ?? r.host?.error ?? null,
    stale,
    alerts,
  };
}

function recordEngineSummary(summary, row, engineErrors, staleRepos) {
  if (row.running) summary.running += 1;
  if (!row.checkout) summary.noCheckout += 1;
  if (row.error) {
    summary.error += 1;
    const list = engineErrors.get(row.error) ?? [];
    list.push(row.repo);
    engineErrors.set(row.error, list);
  }
  if (row.stale) {
    summary.stale += 1;
    staleRepos.push(row.repo);
  }
  if (row.checkout && !row.error && !row.stale) summary.healthy += 1;
}

function rateLimitScore(rl) {
  if (!rl || typeof rl.remaining !== "number" || typeof rl.limit !== "number" || !rl.limit) return null;
  return rl.remaining / rl.limit;
}

function pickRateLimit(current, candidate) {
  if (!candidate) return current;
  if (!current) return candidate;
  const curScore = rateLimitScore(current);
  const nextScore = rateLimitScore(candidate);
  if (curScore != null && nextScore != null && nextScore < curScore) return candidate;
  return current;
}

function pickBackoff(current, candidate) {
  if (!candidate?.until) return current;
  if (!current?.until) return candidate;
  const curAt = Date.parse(current.until);
  const nextAt = Date.parse(candidate.until);
  if (Number.isFinite(nextAt) && (!Number.isFinite(curAt) || nextAt > curAt)) return candidate;
  return current;
}

function trackHostSignals(acc, panel, repo) {
  if (panel?.hostThrottle) {
    acc.hostThrottle = newerByAt(acc.hostThrottle, panel.hostThrottle);
    acc.throttleRepos.push(repo);
  }
  if (panel?.hostFseventsd) {
    acc.hostFseventsd = newerByAt(acc.hostFseventsd, panel.hostFseventsd);
    acc.fseventsdRepos.push(repo);
  }
}

// A stopped repository keeps its last GitHub reading in engine.json, and a reset window
// ends on its own. Neither says anything about the machine now, so both drop out.
function usableRateLimit(rateLimit, stale, now) {
  if (!rateLimit || stale) return null;
  if (typeof rateLimit.resetAt === "string" && rateLimit.resetAt) {
    const resetAt = Date.parse(rateLimit.resetAt);
    if (Number.isFinite(resetAt) && resetAt <= now) return null;
  }
  return rateLimit;
}

function usableBackoff(backoff, stale, now) {
  if (!backoff?.until || stale) return null;
  const until = Date.parse(backoff.until);
  if (Number.isFinite(until) && until <= now) return null;
  return backoff;
}

function trackRateLimit(acc, panel, row) {
  const now = Date.now();
  const rateLimit = usableRateLimit(panel?.health?.rateLimit, row.stale, now);
  if (rateLimit) acc.rateLimit = pickRateLimit(acc.rateLimit, rateLimit);
  const backoff = usableBackoff(panel?.health?.rateLimitBackoff, row.stale, now);
  if (backoff) acc.rateLimitBackoff = pickBackoff(acc.rateLimitBackoff, backoff);
}

function trackSlowTick(acc, row, repo) {
  const slowAlert = Array.isArray(row.alerts) ? row.alerts.find((a) => a?.kind === "slow-tick") : null;
  if (!slowAlert) return;
  if (!acc.slowTickRepos.includes(repo)) acc.slowTickRepos.push(repo);
  acc.slowTickText ??= slowAlert.text ?? null;
  acc.slowTickMsg ??= slowAlert.msg ?? null;
}

function trackMachinePreflight(acc, panel, repo) {
  for (const check of panel?.preflight?.failed ?? []) {
    if (!check || !isMachinePreflight(check.id)) continue;
    mergePreflightCheck(acc.preflightMap, check, repo);
  }
}

function collectRepoFacts(repos) {
  const acc = {
    hostThrottle: null,
    throttleRepos: [],
    hostFseventsd: null,
    fseventsdRepos: [],
    staleRepos: [],
    preflightMap: new Map(),
    engineErrors: new Map(),
    engineRepos: [],
    byRepoProfile: [],
    rateLimit: null,
    rateLimitBackoff: null,
    slowTickRepos: [],
    slowTickText: null,
    slowTickMsg: null,
    summary: { total: repos.length, running: 0, healthy: 0, stale: 0, error: 0, noCheckout: 0 },
  };

  for (const r of repos) {
    const row = summarizeRepo(r);
    acc.engineRepos.push(row);
    recordEngineSummary(acc.summary, row, acc.engineErrors, acc.staleRepos);

    const panel = r.panel ?? null;
    trackHostSignals(acc, panel, r.repo);
    trackRateLimit(acc, panel, row);
    trackSlowTick(acc, row, r.repo);
    trackMachinePreflight(acc, panel, r.repo);
    acc.byRepoProfile.push({
      repo: r.repo,
      profile: panel?.profile?.name ?? null,
      overrides: panel?.profile?.overrides ?? 0,
    });
  }

  return {
    hostThrottle: acc.hostThrottle,
    throttleRepos: acc.throttleRepos,
    hostFseventsd: acc.hostFseventsd,
    fseventsdRepos: acc.fseventsdRepos,
    staleRepos: acc.staleRepos,
    preflight: [...acc.preflightMap.values()],
    engineErrors: acc.engineErrors,
    engineRepos: acc.engineRepos,
    byRepoProfile: acc.byRepoProfile,
    summary: acc.summary,
    rateLimit: acc.rateLimit,
    rateLimitBackoff: acc.rateLimitBackoff,
    slowTickRepos: acc.slowTickRepos,
    slowTickText: acc.slowTickText,
    slowTickMsg: acc.slowTickMsg,
  };
}

function buildHealthItems({ pluginDrift, pluginRunning, pluginOnDisk, facts }) {
  const items = [];
  if (pluginDrift) {
    items.push({
      id: "plugin-drift",
      kind: "plugin-drift",
      severity: "warn",
      actionable: true,
      title: "Plugin version drift",
      detail: `Running ${pluginRunning}, on disk ${pluginOnDisk}`,
      fix: "paseo plugin reload apm",
      command: "paseo plugin reload apm",
      repos: [],
    });
  }
  if (facts.hostFseventsd) {
    items.push({
      id: "host-fseventsd",
      kind: "host-fseventsd",
      severity: "warn",
      actionable: true,
      title: "fseventsd memory high",
      detail: `${facts.hostFseventsd.rssMB} MB (limit ${facts.hostFseventsd.limitMB} MB)`,
      fix: null,
      command: "sudo killall fseventsd",
      repos: facts.fseventsdRepos,
    });
  }
  if (facts.hostThrottle) {
    items.push({
      id: "host-throttle",
      kind: "host-throttle",
      severity: "warn",
      actionable: false,
      title: "Host CPU throttled",
      detail: facts.hostThrottle.reason || `CPU ${facts.hostThrottle.cpuPercent}% (limit ${facts.hostThrottle.limit}%)`,
      fix: null,
      command: null,
      repos: facts.throttleRepos,
    });
  }
  if (facts.staleRepos.length > 0) {
    const detail = facts.staleRepos.length === 1
      ? `${facts.staleRepos[0]} has not ticked recently`
      : `${facts.staleRepos.length} repositories have not ticked recently`;
    items.push({
      id: "stale-ticks",
      kind: "stale-ticks",
      severity: "warn",
      actionable: true,
      title: "Stale engine ticks",
      detail,
      fix: null,
      command: null,
      repos: facts.staleRepos,
    });
  }
  if (facts.slowTickRepos.length > 0) {
    items.push({
      id: "slow-tick",
      kind: "slow-tick",
      severity: "warn",
      actionable: false,
      title: "Slow engine ticks",
      detail: facts.slowTickText || "One or more repositories report slow ticks",
      fix: null,
      command: null,
      msg: facts.slowTickMsg ?? null,
      repos: facts.slowTickRepos,
    });
  }
  for (const check of facts.preflight) {
    const isError = check.level === "fail" || check.level === "error";
    items.push({
      id: `preflight:${check.id}`,
      kind: "preflight",
      severity: isError ? "error" : "warn",
      actionable: isError || Boolean(check.fix),
      title: check.id,
      detail: check.detail,
      fix: check.fix,
      command: check.command ?? null,
      repos: check.repos,
    });
  }
  for (const [message, errRepos] of facts.engineErrors) {
    items.push({
      id: `engine-error:${message}`,
      kind: "engine-error",
      severity: "error",
      actionable: true,
      title: "Engine error",
      detail: message,
      fix: null,
      command: null,
      repos: errRepos,
    });
  }
  return items;
}

function firstStringFromRepos(repos, read) {
  for (const r of repos) {
    const value = read(r);
    if (typeof value === "string" && value) return value;
  }
  return null;
}

function resolveProfileSummary(profileInput, byRepoProfile) {
  const legacy = Boolean(profileInput?.legacy);
  const names = new Set(Array.isArray(profileInput?.profiles) ? profileInput.profiles : []);
  if (legacy && names.size === 0) {
    for (const r of byRepoProfile) if (r.profile) names.add(r.profile);
  }
  const fallbackDefault = legacy ? (byRepoProfile.find((r) => r.profile)?.profile ?? null) : null;
  return {
    default: profileInput?.default ?? fallbackDefault,
    profiles: [...names].sort(),
    legacy,
    byRepo: byRepoProfile,
  };
}

// Aggregates host info, versions, active machine profile, deduplicated host health, providers,
// deduplicated machine decisions, and engine host state across zero or more repositories.
export function aggregateMachineState(input) {
  const repos = Array.isArray(input?.repos) ? input.repos : [];
  const versions = input?.versions ?? {};
  const pluginRunning = versions.pluginRunning ?? null;
  const pluginOnDisk = versions.pluginOnDisk ?? null;
  const cli = versions.cli ?? firstStringFromRepos(repos, (r) => r.panel?.health?.cliVersion);
  const hostname = input?.hostname || firstStringFromRepos(repos, (r) => r.panel?.health?.host) || "unknown";
  const pluginDrift = Boolean(pluginRunning && pluginOnDisk && pluginRunning !== pluginOnDisk);

  const facts = collectRepoFacts(repos);
  const healthItems = buildHealthItems({ pluginDrift, pluginRunning, pluginOnDisk, facts });
  const decisions = mergeDecisions(repos);
  const health = {
    hostThrottle: facts.hostThrottle,
    hostFseventsd: facts.hostFseventsd,
    staleRepos: facts.staleRepos,
    preflight: facts.preflight,
    items: healthItems,
    rateLimit: facts.rateLimit,
    rateLimitBackoff: facts.rateLimitBackoff,
  };
  const { providers, pauses } = mergeProvidersAndPauses(repos);
  const result = {
    at: input?.at ?? new Date().toISOString(),
    hostname,
    versions: { pluginRunning, pluginOnDisk, cli, pluginDrift },
    profile: resolveProfileSummary(input?.profile, facts.byRepoProfile),
    engines: { repos: facts.engineRepos, summary: facts.summary },
    health,
    providers,
    pauses,
    decisions,
    badgeCount: 0,
  };
  result.badgeCount = machineBadgeCount(result);
  return result;
}
