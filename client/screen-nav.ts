// Where the Board screen is (client/Screen.tsx): the view, the page that replaces it, and the one-shot requests the views
// consume (a Review focus, a run to open, a Runs filter, a Lite request, a Needs you request, a card to outline). These change
// together, so one reducer holds them. Each action is one thing the user asked for. Pure: no React here, so node tests it.
import { isRepoSwitch } from "../shared/contracts.ts";
import { sameName } from "../shared/helpers.mjs";
import type { RunFilter } from "../shared/panel.ts";
import type { SettingsDirty } from "./settings-draft.ts";

export type BoardView = "tasks" | "reviews" | "stats" | "apm" | "agents" | "docs";
type Panel = "settings" | "notifications" | "machine";

// Where Settings opens (docs/design/settings-layout.md, Entry points): This machine › Board preferences, Run settings (capacity, or the
// selected profile), Permissions, or Repository › Repository values.
export type SettingsTarget = "board" | "runs" | "profile" | "permissions" | "repository";
// What Back returns to after a shortcut opened Settings: the view that was open, or the Machine page.
export type SettingsFrom = "view" | "machine";

// Screen params that open the Machine page: `view` machine | providers | host, or a `machine`, `provider` or `hostFault` param.
// The page belongs to no repository, so the link needs no configured repository.
const MACHINE_VIEWS = new Set(["machine", "providers", "host"]);
export function machineLink(params: Record<string, string | undefined> | null | undefined): boolean {
  if (!params) return false;
  if (params.view && MACHINE_VIEWS.has(params.view)) return true;
  return Boolean(params.machine || params.provider || params.hostFault);
}

// One step of the once-per-link rule. The params effect runs again when `configured` or `ready` changes, with the same
// `paramKey`: a link already handled must not pull the user back to the page. A non-machine link clears the record.
export function machineLinkStep(handled: string | null, paramKey: string, isMachine: boolean, ready: boolean): { open: boolean; handled: string | null } {
  if (!isMachine) return { open: false, handled: null };
  if (!ready || handled === paramKey) return { open: false, handled };
  return { open: true, handled: paramKey };
}

// Finds a configured repository by case-insensitive name. Callers check this before running a leave guard so an unknown
// repository link never prompts to discard or zeroes the dirty counts while Settings stays open.
export function findConfiguredRepo(repos: readonly string[], name: string | undefined): string | undefined {
  return name ? repos.find((r) => sameName(r, name)) : undefined;
}

// The dirty counts that remain after confirming Discard: a repository switch drops only Run settings edits, while Board
// preferences stay mounted; leaving Settings drops both.
export function discardCountsAfter(dirty: SettingsDirty, scope: "leave" | "repoSwitch"): SettingsDirty {
  return scope === "repoSwitch"
    ? { leave: Math.max(0, dirty.leave - dirty.repoSwitch), repoSwitch: 0 }
    : { leave: 0, repoSwitch: 0 };
}

export type ParamView = "needs" | "reviews" | "apm" | "running" | "stats";
const PARAM_VIEWS = new Set<string>(["needs", "reviews", "apm", "running", "stats"]);
type ParamNavAction =
  | { kind: "issue"; repo: string; issue: number }
  | { kind: "notifications"; repo: string }
  | { kind: "view"; view: ParamView; repo?: string }
  | { kind: "repo"; repo: string }
  | { kind: "noop" };

// Resolves a non-machine screen-params link into the navigation that will actually run, so `Screen` only applies the
// `leave` guard when Settings is really closing and uses `repoSwitch` for a repository-only switch.
export function paramNavAction(params: Record<string, string | undefined> | null | undefined, repos: readonly string[], currentRepo: string): ParamNavAction {
  if (!params) return { kind: "noop" };
  if (params.issue && params.repo) {
    const own = findConfiguredRepo(repos, params.repo);
    return own ? { kind: "issue", repo: own, issue: Number(params.issue) } : { kind: "noop" };
  }
  if (params.notifications && params.repo) {
    const own = findConfiguredRepo(repos, params.repo);
    return own ? { kind: "notifications", repo: own } : { kind: "noop" };
  }
  if (params.view && PARAM_VIEWS.has(params.view)) {
    return { kind: "view", view: params.view as ParamView, repo: findConfiguredRepo(repos, params.repo) };
  }
  if (params.repo) {
    const own = findConfiguredRepo(repos, params.repo);
    if (own && isRepoSwitch(own, currentRepo)) return { kind: "repo", repo: own };
  }
  return { kind: "noop" };
}

export type NavState = {
  view: BoardView;
  // Settings, the notifications page and the Machine page replace the view while open; null when closed.
  panel: Panel | null;
  // The group a shortcut asked Settings to open (a nonce, so the same group can be asked for again), and where Back goes.
  // A plain open of Settings (the toolbar button) has no target and no opener.
  settingsTarget: { target: SettingsTarget; nonce: number } | null;
  settingsFrom: SettingsFrom | null;
  // The run the Runs panel opens. The nonce makes a second request for the same run fire again.
  apmRun: { run: string; nonce: number } | null;
  // The Runs filter Agents › Lite applies once on arrival. The nonce makes a repeat request fire again.
  runsFilter: { filter: RunFilter; nonce: number } | null;
  // A request to show Agents in Lite (a nonce).
  liteRequest: number;
  // The pull request For you scrolls to (a nonce, so the same PR can be asked for again).
  focusPr: { key: string; nonce: number } | null;
  // A request to open Needs you (a nonce).
  needsNonce: number;
  // The card outlined for a moment.
  highlight: string | null;
};

export type NavAction =
  | { type: "showView"; view: BoardView }
  | { type: "openPanel"; panel: Panel }
  | { type: "openSettings"; target: SettingsTarget; from: SettingsFrom }
  | { type: "closePanel" }
  | { type: "closeSettings" }
  | { type: "openMachine" }
  | { type: "openReview"; key?: string }
  | { type: "openApm" }
  | { type: "openRuns"; run?: string; filter?: RunFilter }
  | { type: "showIssue"; key: string }
  | { type: "openNeeds" }
  | { type: "switchRepo" }
  | { type: "consumeFocus" }
  | { type: "consumeRun" }
  | { type: "consumeRunsFilter" }
  | { type: "clearHighlight" };

export const initialNav: NavState = {
  view: "reviews", panel: null, settingsTarget: null, settingsFrom: null, apmRun: null, runsFilter: null, liteRequest: 0, focusPr: null, needsNonce: 0, highlight: null,
};

// One transition per action type.
const transitions: { [K in NavAction["type"]]: (s: NavState, a: Extract<NavAction, { type: K }>) => NavState } = {
  // A view shows in place of any open page.
  showView: (s, a) => ({ ...s, view: a.view, panel: null, settingsTarget: null, settingsFrom: null }),
  // A page opened by its own button has no shortcut target: Settings opens on Board preferences and has no Back to an opener.
  openPanel: (s, a) => ({ ...s, panel: a.panel, settingsTarget: null, settingsFrom: null }),
  // A shortcut opens Settings on one group and remembers its opener for Back.
  openSettings: (s, a) => ({ ...s, panel: "settings", settingsTarget: { target: a.target, nonce: (s.settingsTarget?.nonce ?? 0) + 1 }, settingsFrom: a.from }),
  closePanel: (s) => ({ ...s, panel: null, settingsTarget: null, settingsFrom: null }),
  // Back from a shortcut: to the Machine page when it opened Settings, else to the view that was open.
  closeSettings: (s) => ({ ...s, panel: s.settingsFrom === "machine" ? "machine" : null, settingsTarget: null, settingsFrom: null }),
  // The Machine page replaces the view.
  openMachine: (s) => ({ ...s, panel: "machine", settingsTarget: null, settingsFrom: null }),
  // For you; with a pull request, its card is outlined and focused.
  openReview: (s, a) => (a.key === undefined
    ? { ...s, view: "reviews", panel: null }
    : { ...s, view: "reviews", panel: null, highlight: a.key, focusPr: { key: a.key, nonce: (s.focusPr?.nonce ?? 0) + 1 } }),
  // The APM view opens with no run to open.
  openApm: (s) => ({ ...s, view: "apm", panel: null, apmRun: null }),
  // Agents in Lite: with a run its task brief opens, without one the Runs list (optionally on a chosen filter).
  openRuns: (s, a) => ({
    ...s, view: "agents", panel: null, liteRequest: s.liteRequest + 1,
    apmRun: a.run ? { run: a.run, nonce: (s.apmRun?.nonce ?? 0) + 1 } : null,
    runsFilter: a.filter ? { filter: a.filter, nonce: (s.runsFilter?.nonce ?? 0) + 1 } : null,
  }),
  showIssue: (s, a) => ({ ...s, view: "tasks", panel: null, highlight: a.key }),
  openNeeds: (s) => ({ ...s, view: "reviews", panel: null, needsNonce: s.needsNonce + 1 }),
  // A repository switch drops the requests aimed at the old repository, so they cannot fire when it is chosen again.
  // These clears return the same state when there is nothing to clear, so React renders nothing again.
  switchRepo: (s) => (s.focusPr === null && s.apmRun === null && s.runsFilter === null ? s : { ...s, focusPr: null, apmRun: null, runsFilter: null }),
  consumeFocus: (s) => (s.focusPr === null ? s : { ...s, focusPr: null }),
  consumeRun: (s) => (s.apmRun === null ? s : { ...s, apmRun: null }),
  consumeRunsFilter: (s) => (s.runsFilter === null ? s : { ...s, runsFilter: null }),
  clearHighlight: (s) => (s.highlight === null ? s : { ...s, highlight: null }),
};

export function navReducer(s: NavState, a: NavAction): NavState {
  return (transitions[a.type] as (s: NavState, a: NavAction) => NavState)(s, a);
}
