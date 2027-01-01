// Machine-level feed (`apm.machine`) and cross-repository machine write RPCs (`apm.machine.decide`,
// `apm.machine.pause`, `apm.machine.profile.use`, and optional-repo `apm.quota.history`).
// Works with zero or multiple configured repositories without importing workflow/lib (test/plugin-boundary.test.ts).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { windowSpeedSample, type QuotaWindow } from "../shared/burn-rate.ts";
import type { HeartbeatEvent } from "../shared/heartbeat.ts";
import { firstLine } from "../shared/helpers.mjs";
import { ignore } from "../shared/ignore.mjs";
import { aggregateMachineState, isMachineDecision, machineDecisionKey } from "../shared/machine.mjs";
import { machineFeedSchema, type MachineFeed } from "../shared/machine-rpc.ts";
import { isQuotaPause, type HostState, type Panel, type ProviderBlock } from "../shared/panel.ts";
import { FALLBACK_MS, feedHandler, heartbeat, PUSH_MS } from "./apm.ts";
import { machineProfilesDir } from "./apm-paths.mjs";
import { quotaWindowsOf } from "./quota-history.ts";
import { editSettings, parseSettings, selectMachineProfile } from "./settings.mjs";

export type MachinePanelRead = {
  checkout: string | null;
  panel: Partial<Pick<Panel, "health" | "stale" | "alerts" | "hostThrottle" | "hostFseventsd" | "preflight" | "profile" | "providers" | "runtime" | "runtimeError" | "decisions">> | null;
  error: string | null;
};

type Decision = NonNullable<NonNullable<MachinePanelRead["panel"]>["decisions"]>[number];

export type MachineDeps = {
  repos(): Promise<string[]>;
  checkoutOf(repo: string): Promise<string | null>;
  host(repo: string): HostState | null;
  readStatus(repo: string, fresh?: boolean): Promise<MachinePanelRead>;
  readInbox(repo: string, fresh?: boolean): Promise<MachinePanelRead>;
  readRuntime?: (repo: string, fresh?: boolean) => Promise<MachinePanelRead>;
  decide(repo: string, id: string, option: string, note?: string, pattern?: string): Promise<{ ok: true; message: string }>;
  // Removes one runtime entry (`apm-flow runtime rm <id>`). The board's Auto mode uses it to lift a person's pause only.
  release?: (repo: string, id: string) => Promise<unknown>;
  pause(repo: string, opts: { provider?: string; pause: boolean; now?: boolean; noNew?: boolean; autoResumeOnQuota?: boolean; reason?: string; restartStopped?: boolean; dropRuns?: string[] }): Promise<{ ok: true; message: string }>;
  cli(checkout: string, args: string[]): Promise<string>;
  login(): Promise<string>;
  changed(repo: string): void;
  nudge(repo?: string, opts?: { refreshGithub?: boolean }): void;
  hostname?: () => string;
  pluginVersion: string | null;
  onDiskPluginVersion: () => string | null;
  cliVersion: () => Promise<string | null>;
  env?: NodeJS.ProcessEnv;
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
};

function compactWindow(w: QuotaWindow): QuotaWindow {
  const { history: _history, ...rest } = w;
  return { ...rest, speed: windowSpeedSample(w) };
}

function compactProvider(prov: ProviderBlock): ProviderBlock {
  if (!prov.quota) return prov;
  const poolWindows = prov.quota.poolWindows
    ? Object.fromEntries(Object.entries(prov.quota.poolWindows).map(([k, ws]) => [k, ws.map(compactWindow)]))
    : undefined;
  return {
    ...prov,
    quota: {
      ...prov.quota,
      windows: prov.quota.windows.map(compactWindow),
      ...(poolWindows !== undefined ? { poolWindows } : {}),
    },
  };
}

function readProfileState(env: NodeJS.ProcessEnv) {
  const { raw } = parseSettings(env);
  const profilesDir = machineProfilesDir(env);
  let profiles: string[] = [];
  try {
    if (fs.existsSync(profilesDir)) {
      profiles = fs.readdirSync(profilesDir)
        .filter((f) => f.endsWith(".yml"))
        .map((f) => f.slice(0, -4))
        .filter(Boolean)
        .sort();
    }
  } catch (e) {
    ignore("unreadable profiles directory yields an empty profile list", e);
  }
  const profilesObj = raw && typeof raw.profiles === "object" && raw.profiles !== null ? raw.profiles as { default?: unknown } : null;
  const defaultProfile = typeof profilesObj?.default === "string" && profilesObj.default ? profilesObj.default : null;
  const legacy = !raw && profiles.length === 0;
  return { default: defaultProfile, profiles, legacy };
}

function quotaProviderFrom(key: string, decisionTarget?: string | null): string | null {
  const fromKey = /^quota:([^@]+)@/.exec(key)?.[1];
  if (fromKey) return fromKey;
  if (typeof decisionTarget === "string") {
    if (decisionTarget.startsWith("provider-")) return decisionTarget.slice("provider-".length);
    if (decisionTarget.startsWith("provider:")) return decisionTarget.slice("provider:".length);
  }
  return null;
}

export function createMachine(deps: MachineDeps) {
  const env = deps.env ?? process.env;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const fn of [...listeners]) fn();
  };

  async function read(fresh = false): Promise<MachineFeed> {
    const [repoList, cli] = await Promise.all([
      deps.repos(),
      deps.cliVersion().catch((e) => {
        ignore("CLI version lookup failure leaves cli version null", e);
        return null;
      }),
    ]);
    const pluginOnDisk = deps.onDiskPluginVersion();
    const profile = readProfileState(env);
    const repoInputs = await Promise.all(repoList.map(async (repo) => {
      const [statusRead, inboxRead, runtimeRead] = await Promise.all([
        deps.readStatus(repo, fresh),
        deps.readInbox(repo, fresh),
        deps.readRuntime ? deps.readRuntime(repo, fresh) : Promise.resolve(null),
      ]);
      const host = deps.host(repo) ?? (statusRead.checkout ? { checkout: statusRead.checkout, running: false, lastTick: null, error: null } : null);
      const panel = statusRead.panel
        ? {
            ...statusRead.panel,
            ...(statusRead.panel.providers ? { providers: statusRead.panel.providers.map(compactProvider) } : {}),
          }
        : null;
      const runtime = runtimeRead && !runtimeRead.error && !runtimeRead.panel?.runtimeError && Array.isArray(runtimeRead.panel?.runtime)
        ? runtimeRead.panel.runtime
        : undefined;
      const decisions = inboxRead.panel?.decisions ?? statusRead.panel?.decisions ?? [];
      const error = statusRead.error ?? inboxRead.error ?? null;
      return { repo, host, panel, ...(runtime !== undefined ? { runtime } : {}), decisions, error };
    }));
    const hostname = deps.hostname ? deps.hostname() : os.hostname();
    const state = aggregateMachineState({
      at: new Date(deps.now()).toISOString(),
      hostname,
      versions: { pluginRunning: deps.pluginVersion, pluginOnDisk, cli },
      profile,
      repos: repoInputs,
    });
    return machineFeedSchema.parse(state);
  }

  async function watch(push: (event: MachineFeed | HeartbeatEvent) => Promise<void> | void, signal: AbortSignal) {
    if (signal.aborted) return;
    let last = "";
    let timer: unknown = null;
    let stopped = false;

    const send = async (fresh = false) => {
      if (signal.aborted || stopped) return;
      const event = await read(fresh);
      if (signal.aborted || stopped) return;
      const key = JSON.stringify({ ...event, at: undefined });
      if (key === last) return;
      last = key;
      await Promise.resolve(push(event)).catch((e) => ignore("the subscriber is gone; the abort ends the watch", e));
    };

    const onChange = () => void send(true).catch((e) => ignore("machine feed refresh failed; next tick retries", e));
    listeners.add(onChange);
    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      listeners.delete(onChange);
      if (timer !== null) {
        deps.clearTimer(timer);
        timer = null;
      }
    };
    signal.addEventListener("abort", cleanup, { once: true });

    try {
      await send();
    } catch (e) {
      signal.removeEventListener("abort", cleanup);
      cleanup();
      throw e;
    }
    if (signal.aborted || stopped) {
      signal.removeEventListener("abort", cleanup);
      cleanup();
      return;
    }

    const nextInterval = async () => {
      try {
        const list = await deps.repos();
        return list.length > 0 && list.every((repo) => deps.host(repo)) ? FALLBACK_MS : PUSH_MS;
      } catch {
        return PUSH_MS;
      }
    };
    const loop = () => {
      if (signal.aborted || stopped) return;
      void nextInterval().then((ms) => {
        if (signal.aborted || stopped) return;
        timer = deps.setTimer(() => {
          timer = null;
          if (signal.aborted || stopped) return;
          void send().catch((e) => ignore("machine feed poll failed; next tick retries", e)).finally(() => {
            if (!signal.aborted && !stopped) loop();
          });
        }, ms);
      });
    };
    loop();
    heartbeat(push, signal, deps.setTimer, deps.clearTimer);
  }

  async function pauseQuotaAcrossRepos(repoList: string[], provider: string, note: string | undefined, errors: { repo: string; error: string }[]) {
    const paused: string[] = [];
    for (const repo of repoList) {
      const checkout = await deps.checkoutOf(repo).catch((e) => {
        ignore("checkout lookup failure skips repository during quota pause", e);
        return null;
      });
      if (!checkout) continue;
      try {
        await deps.pause(repo, {
          provider,
          pause: true,
          reason: note?.trim() || `paused ${provider} from machine decision`,
        });
        paused.push(repo);
      } catch (e) {
        errors.push({ repo, error: firstLine(e) });
      }
    }
    return paused;
  }

  async function decide({ key, option, note, pattern }: { key: string; option: string; note?: string; pattern?: string }) {
    const repoList = await deps.repos();
    const settled: { repo: string; id: string }[] = [];
    const errors: { repo: string; error: string }[] = [];
    let matchedCount = 0;
    let matchedKind: string | null = null;
    let matchedTarget: string | null = null;

    for (const repo of repoList) {
      let inboxRead: MachinePanelRead;
      try {
        inboxRead = await deps.readInbox(repo, true);
      } catch (e) {
        errors.push({ repo, error: firstLine(e) });
        continue;
      }
      if (inboxRead.error) {
        errors.push({ repo, error: inboxRead.error });
        continue;
      }
      const matches = (inboxRead.panel?.decisions ?? []).filter((d) => isMachineDecision(d) && machineDecisionKey(d) === key);
      matchedCount += matches.length;
      for (const d of matches) {
        if (!matchedKind && d.kind) matchedKind = d.kind;
        if (!matchedTarget && d.target) matchedTarget = d.target;
        try {
          await deps.decide(repo, d.id, option, note, pattern);
          settled.push({ repo, id: d.id });
        } catch (e) {
          errors.push({ repo, error: firstLine(e) });
        }
      }
    }

    const isQuotaPause = settled.length > 0 && option.toLowerCase() === "pause" && (key.startsWith("quota:") || matchedKind === "quota");
    const provider = isQuotaPause ? quotaProviderFrom(key, matchedTarget) : null;
    const paused = provider ? await pauseQuotaAcrossRepos(repoList, provider, note, errors) : [];

    notify();
    return { ok: true as const, matched: matchedCount > 0, settled, ...(paused.length ? { paused } : {}), errors };
  }

  // The machine decision of a key, as `decide` finds it: the first match and every repository that holds it. A repository
  // whose inbox cannot be read is skipped while another one holds the key. With no match and a failed read, it throws the
  // first read error: the card may still be open in that repository. Null when every read worked and none holds the key.
  async function decisionOf(key: string): Promise<{ decision: Decision; repos: { repo: string; id: string }[] } | null> {
    let decision: Decision | null = null;
    const repos: { repo: string; id: string }[] = [];
    let firstError: string | null = null;
    for (const repo of await deps.repos()) {
      let inboxRead: MachinePanelRead;
      try {
        inboxRead = await deps.readInbox(repo, true);
      } catch (e) {
        firstError ??= `${repo}: ${firstLine(e)}`;
        continue;
      }
      if (inboxRead.error) {
        firstError ??= `${repo}: ${inboxRead.error}`;
        continue;
      }
      for (const d of inboxRead.panel?.decisions ?? []) {
        if (!isMachineDecision(d) || machineDecisionKey(d) !== key) continue;
        decision ??= d;
        repos.push({ repo, id: d.id });
      }
    }
    if (!decision && firstError) throw new Error(firstError);
    return decision ? { decision, repos } : null;
  }

  // Auto: remove the active pauses a person set on the provider. The engine's quota pauses stay: `resume` would delete them
  // too, and it fails while usage is over `pausePercent`.
  async function releaseManualPauses(repo: string, provider: string) {
    const release = deps.release;
    if (!release) throw new Error("This board cannot lift a pause: the release write is missing.");
    const read = deps.readRuntime ? await deps.readRuntime(repo, true) : await deps.readStatus(repo, true);
    if (read.error) throw new Error(read.error);
    // An unreadable runtime store reads as an empty list: Auto must fail then, not report a pause that stays as lifted.
    if (read.panel?.runtimeError) throw new Error(read.panel.runtimeError);
    const entries = read.panel?.runtime ?? (read.panel?.providers ?? []).flatMap((p) => (p.pause ? [p.pause] : []));
    // A pool also lifts its base's pause: the base stops every pool of it, so the pool would stay Off otherwise.
    const names = new Set([provider, provider.split(":")[0]]);
    const held = entries.filter((e) => e.kind === "pause" && !e.expired && names.has(e.provider ?? "") && !isQuotaPause(e));
    for (const e of held) {
      try {
        await release(repo, e.id);
      } catch (err) {
        // A timed pause can expire between the read and the removal: it is gone, which is what Auto asks for.
        if (!/no runtime entry/i.test(firstLine(err))) throw err;
      }
    }
  }

  async function pause(input: { provider: string; pause: boolean; mode?: "auto" | "off"; now?: boolean; noNew?: boolean; autoResumeOnQuota?: boolean; reason?: string; restartStopped?: boolean; dropRuns?: string[] }) {
    const { mode, ...opts } = input;
    const repoList = await deps.repos();
    const applied: string[] = [];
    const skipped: string[] = [];
    const errors: { repo: string; error: string }[] = [];

    for (const repo of repoList) {
      let checkout: string | null = null;
      try {
        checkout = await deps.checkoutOf(repo);
      } catch (e) {
        errors.push({ repo, error: firstLine(e) });
        continue;
      }
      if (!checkout) {
        skipped.push(repo);
        continue;
      }
      try {
        // Off never drains or stops live runs (no `--now`): it only holds new work, with no expiry and no automatic resume.
        if (mode === "off") await deps.pause(repo, { provider: opts.provider, pause: true, autoResumeOnQuota: false });
        else if (mode === "auto") await releaseManualPauses(repo, opts.provider);
        else await deps.pause(repo, opts);
        applied.push(repo);
      } catch (e) {
        errors.push({ repo, error: firstLine(e) });
      }
    }

    notify();
    return { ok: true as const, applied, skipped, errors };
  }

  async function profileUse({ name, drain }: { name: string; drain?: boolean }) {
    const repoList = await deps.repos();
    const withCheckout: { repo: string; checkout: string }[] = [];
    for (const repo of repoList) {
      const checkout = await deps.checkoutOf(repo).catch((e) => {
        ignore("checkout lookup failure treats repository as having no checkout", e);
        return null;
      });
      if (checkout) withCheckout.push({ repo, checkout });
    }
    const profileState = readProfileState(env);

    // Zero configured repositories or zero checkouts: update settings.yml directly via server/settings.mjs.
    if (withCheckout.length === 0) {
      if (!/^[a-zA-Z0-9._-]+$/.test(name) || name === "." || name === "..") {
        throw new Error(`Invalid profile name: ${name}.`);
      }
      const profilesDir = path.resolve(machineProfilesDir(env));
      const profileFile = path.resolve(profilesDir, `${name}.yml`);
      if (path.dirname(profileFile) !== profilesDir || !fs.existsSync(profileFile)) {
        throw new Error(`Profile ${name} not found.`);
      }
      selectMachineProfile(env, null, name);
      notify();
      return { ok: true as const, message: `Switched machine default profile to ${name}.`, applied: [], errors: [] };
    }

    const by = await deps.login();
    const args = ["profile", "use", name, ...(drain ? ["--drain"] : []), "--by", by];

    // New machine layout: try checkouts in order until one updates settings.yml profiles.default without `--repo`.
    if (!profileState.legacy) {
      const errors: { repo: string; error: string }[] = [];
      for (const { repo, checkout } of withCheckout) {
        try {
          const out = await deps.cli(checkout, args);
          for (const r of repoList) {
            deps.changed(r);
            deps.nudge(r);
          }
          notify();
          return {
            ok: true as const,
            message: out.trim().split("\n").at(-1) || `Switched machine default profile to ${name}.`,
            applied: [repo],
            errors,
          };
        } catch (e) {
          errors.push({ repo, error: firstLine(e) });
        }
      }
      throw new Error(errors.map((e) => `${e.repo}: ${e.error}`).join("; "));
    }

    // Legacy per-repository layout: switch each configured repository checkout.
    const applied: string[] = [];
    const errors: { repo: string; error: string }[] = [];
    for (const { repo, checkout } of withCheckout) {
      try {
        await deps.cli(checkout, args);
        applied.push(repo);
        deps.changed(repo);
        deps.nudge(repo);
      } catch (e) {
        errors.push({ repo, error: firstLine(e) });
      }
    }
    notify();
    if (applied.length === 0 && errors.length > 0) {
      throw new Error(errors.map((e) => `${e.repo}: ${e.error}`).join("; "));
    }
    return {
      ok: true as const,
      message: `Switched profile to ${name} in ${applied.length} repository(ies).`,
      applied,
      errors,
    };
  }

  // The provider is known when the panel of at least one registered repository lists it as a provider or a target:
  // settings.yml is machine-wide, but each repository has its own effective config.
  async function knownProvider(repoList: string[], provider: string) {
    for (const repo of repoList) {
      const snap = await deps.readStatus(repo).catch((e) => {
        ignore("an unreadable repository panel does not know the provider", e);
        return null;
      });
      if (snap?.panel?.providers?.some((p) => p.name === provider || p.targets?.includes(provider))) return true;
    }
    return false;
  }

  // The board's threshold edit (docs/design.md 14.6): quota.providers.<provider>.<field> at the top level of
  // settings.yml, with the settings lock and the schema check of editSettings. Writes nothing when it refuses.
  async function quotaSet({ provider, pausePercent, weeklyAskPercent }: { provider: string; pausePercent?: number; weeklyAskPercent?: number }) {
    // The board shows each message after "Not saved:".
    if (!/^[^.\s]+$/.test(provider)) throw new Error(`${JSON.stringify(provider)} is not a provider name.`);
    const values = { pausePercent, weeklyAskPercent };
    const changes: Record<string, number> = {};
    for (const [field, value] of Object.entries(values)) {
      if (value === undefined) continue;
      if (!Number.isInteger(value) || value < 1 || value > 100) throw new Error(`${field} must be a whole number from 1 to 100.`);
      changes[`quota.providers.${provider}.${field}`] = value;
    }
    if (!Object.keys(changes).length) throw new Error("no value to change.");
    if (readProfileState(env).legacy) throw new Error("this machine uses the per-repository config layout. Run apm-flow migrate to change thresholds here.");
    const repoList = await deps.repos();
    if (!(await knownProvider(repoList, provider))) throw new Error(`no registered repository knows the provider ${provider}.`);
    editSettings(changes, { env });
    for (const repo of repoList) {
      deps.changed(repo);
      deps.nudge(repo);
    }
    notify();
    const text = Object.entries(values).filter(([, v]) => v !== undefined).map(([k, v]) => `${k} ${v}%`).join(", ");
    return { ok: true as const, message: `Saved ${provider}: ${text}.` };
  }

  async function quotaHistory(provider: string) {
    const repoList = await deps.repos();
    for (const repo of repoList) {
      const snap = await deps.readStatus(repo);
      if (snap.error || !snap.panel?.providers) continue;
      const windows = quotaWindowsOf(snap.panel.providers.find((p) => p.name === provider));
      if (windows.length > 0) return { windows };
    }
    return { windows: [] };
  }

  return {
    read,
    watch,
    changed: notify,
    decide,
    decisionOf,
    pause,
    profileUse,
    quotaSet,
    quotaHistory,
  };
}

export function machineHandler(watch: ReturnType<typeof createMachine>["watch"]) {
  return feedHandler<Record<string, never>, MachineFeed | HeartbeatEvent>((_input, push, signal) => watch(push, signal));
}
