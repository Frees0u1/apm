// Pure machine-level decision classification, deduplication, and state aggregation helpers.
// Zero Node imports and no import.meta: shared by the board server, client, and tests.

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

function addActivePause(map, entry) {
  if (entry?.kind === "pause" && !entry.expired && typeof entry.provider === "string" && entry.provider && !map.has(entry.provider)) {
    map.set(entry.provider, entry);
  }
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
  if (p.quota && (!acc.quota || (hasGoodQuota(p.quota) && !hasGoodQuota(acc.quota)))) {
    acc.quota = p.quota;
  }
  if (p.status && (!acc.status || (acc.status.available && !p.status.available))) {
    acc.status = p.status;
  }
}

function mergeProvidersAndPauses(repos) {
  const byName = new Map();
  const allPauses = new Map();
  const pausedReposByBase = new Map();
  for (const r of repos) {
    const repoPauses = repoPausesOf(r);
    for (const [provider, entry] of repoPauses) {
      if (!allPauses.has(provider)) allPauses.set(provider, entry);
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
          quota: null,
          status: null,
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
      pause: providerPauses[0] ?? null,
      pauses: providerPauses,
      quota: acc.quota,
      status: acc.status,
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

function collectRepoFacts(repos) {
  let hostThrottle = null;
  const throttleRepos = [];
  let hostFseventsd = null;
  const fseventsdRepos = [];
  const staleRepos = [];
  const preflightMap = new Map();
  const engineErrors = new Map();
  const engineRepos = [];
  const byRepoProfile = [];
  const summary = { total: repos.length, running: 0, healthy: 0, stale: 0, error: 0, noCheckout: 0 };

  for (const r of repos) {
    const row = summarizeRepo(r);
    engineRepos.push(row);
    recordEngineSummary(summary, row, engineErrors, staleRepos);

    const panel = r.panel ?? null;
    if (panel?.hostThrottle) {
      hostThrottle = newerByAt(hostThrottle, panel.hostThrottle);
      throttleRepos.push(r.repo);
    }
    if (panel?.hostFseventsd) {
      hostFseventsd = newerByAt(hostFseventsd, panel.hostFseventsd);
      fseventsdRepos.push(r.repo);
    }
    for (const check of panel?.preflight?.failed ?? []) mergePreflightCheck(preflightMap, check, r.repo);
    byRepoProfile.push({
      repo: r.repo,
      profile: panel?.profile?.name ?? null,
      overrides: panel?.profile?.overrides ?? 0,
    });
  }

  return {
    hostThrottle,
    throttleRepos,
    hostFseventsd,
    fseventsdRepos,
    staleRepos,
    preflight: [...preflightMap.values()],
    engineErrors,
    engineRepos,
    byRepoProfile,
    summary,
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
      repos: facts.staleRepos,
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
