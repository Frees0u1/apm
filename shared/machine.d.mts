import type { Decision, HostState, Panel, ProviderBlock, RuntimeEntry } from "./panel.ts";
import type { WireMessage } from "./wire-message.ts";

export type MachineDecisionLike = {
  id?: string;
  kind?: string;
  key?: string;
  target?: string;
  title?: string | null;
  titleMsg?: WireMessage | null;
  question?: string;
  questionMsg?: WireMessage | null;
  ref?: { issue?: number | null; pr?: number | null } | null;
  context?: Record<string, unknown> | null;
};

export type MachineHealthItem = {
  id: string;
  kind: "plugin-drift" | "host-throttle" | "host-fseventsd" | "stale-ticks" | "slow-tick" | "preflight" | "engine-error";
  severity: "error" | "warn";
  actionable: boolean;
  title: string;
  detail: string;
  fix: string | null;
  command: string | null;
  msg: WireMessage | null;
  repos: string[];
};

export type MachinePreflightItem = {
  id: string;
  level: string;
  detail: string;
  fix: string | null;
  command: string | null;
  repos: string[];
};

export type MachineProvider = ProviderBlock & {
  pauses: RuntimeEntry[];
  repos: string[];
  pausedRepos: string[];
  allPaused: boolean;
};

export type MachineDecision = {
  key: string;
  decision: Decision;
  repos: { repo: string; id: string }[];
  at: string;
};

export type MachineEngineRepo = {
  repo: string;
  checkout: string | null;
  running: boolean;
  lastTick: number | null;
  error: string | null;
  stale: boolean;
  alerts: { kind: "stale" | "slow-tick"; text: string; msg?: WireMessage }[];
};

export type MachineState = {
  at: string;
  hostname: string;
  versions: {
    pluginRunning: string | null;
    pluginOnDisk: string | null;
    cli: string | null;
    pluginDrift: boolean;
  };
  profile: {
    default: string | null;
    profiles: string[];
    legacy: boolean;
    byRepo: { repo: string; profile: string | null; overrides: number }[];
  };
  engines: {
    repos: MachineEngineRepo[];
    summary: {
      total: number;
      running: number;
      healthy: number;
      stale: number;
      error: number;
      noCheckout: number;
    };
  };
  health: {
    hostThrottle: NonNullable<Panel["hostThrottle"]> | null;
    hostFseventsd: NonNullable<Panel["hostFseventsd"]> | null;
    staleRepos: string[];
    preflight: MachinePreflightItem[];
    items: MachineHealthItem[];
    rateLimit: NonNullable<NonNullable<Panel["health"]>["rateLimit"]> | null;
    rateLimitBackoff: NonNullable<NonNullable<Panel["health"]>["rateLimitBackoff"]> | null;
  };
  providers: MachineProvider[];
  pauses: RuntimeEntry[];
  decisions: MachineDecision[];
  badgeCount: number;
};

export type AggregateMachineRepoInput = {
  repo: string;
  host: HostState | null;
  panel: Partial<Pick<Panel, "health" | "stale" | "alerts" | "hostThrottle" | "hostFseventsd" | "preflight" | "profile" | "providers" | "runtime">> | null;
  runtime?: RuntimeEntry[] | null;
  decisions?: Decision[];
  error?: string | null;
};

export type AggregateMachineInput = {
  at: string;
  hostname: string;
  versions: {
    pluginRunning: string | null;
    pluginOnDisk: string | null;
    cli: string | null;
  };
  profile: {
    default: string | null;
    profiles: string[];
    legacy: boolean;
  };
  repos: AggregateMachineRepoInput[];
};

export function isMachineDecision(decision: MachineDecisionLike | null | undefined): boolean;
export function isMachinePreflight(id: string | null | undefined): boolean;
export function machineDecisionKey(decision: MachineDecisionLike | null | undefined): string;
export function aggregateMachineState(input: AggregateMachineInput): MachineState;
export function machineBadgeCount(state: Pick<MachineState, "decisions" | "health"> | null | undefined): number;
