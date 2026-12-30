// Where the Board screen is (client/Screen.tsx): the view, the page that replaces it, and the one-shot requests the views
// consume (a Review focus, a run to open, a Runs filter, a Lite request, a Needs you request, a card to outline). These change
// together, so one reducer holds them. Each action is one thing the user asked for. Pure: no React here, so node tests it.
import type { RunFilter } from "../shared/panel.ts";

export type BoardView = "tasks" | "reviews" | "stats" | "apm" | "agents" | "docs";
type Panel = "settings" | "apm-config" | "notifications" | "machine";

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

export type NavState = {
  view: BoardView;
  // Settings, the notifications page and the APM configuration page replace the view while open; null when closed.
  panel: Panel | null;
  // What the configuration page scrolls to when it opens.
  configRepo?: string;
  configFocus: "profile" | "permissions" | undefined;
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
  | { type: "openPanel"; panel: Panel; focus?: "profile" | "permissions"; repo?: string }
  | { type: "closePanel" }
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
  view: "reviews", panel: null, configFocus: undefined, apmRun: null, runsFilter: null, liteRequest: 0, focusPr: null, needsNonce: 0, highlight: null,
};

// One transition per action type.
const transitions: { [K in NavAction["type"]]: (s: NavState, a: Extract<NavAction, { type: K }>) => NavState } = {
  // A view shows in place of any open page.
  showView: (s, a) => ({ ...s, view: a.view, panel: null }),
  // The configuration page opens with the focus it was asked for; the other pages keep the last one.
  openPanel: (s, a) => ({ ...s, panel: a.panel, configRepo: a.repo, configFocus: a.panel === "apm-config" ? a.focus : s.configFocus }),
  closePanel: (s) => ({ ...s, panel: s.panel === "apm-config" && s.configFocus === "permissions" ? "settings" : null, configRepo: undefined }),
  // The Machine page replaces the view; it is no repository's page, so it keeps no repository request.
  openMachine: (s) => ({ ...s, panel: "machine", configRepo: undefined }),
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
  switchRepo: (s) => (s.focusPr === null && s.apmRun === null && s.runsFilter === null && !s.configRepo ? s : { ...s, focusPr: null, apmRun: null, runsFilter: null, configRepo: undefined }),
  consumeFocus: (s) => (s.focusPr === null ? s : { ...s, focusPr: null }),
  consumeRun: (s) => (s.apmRun === null ? s : { ...s, apmRun: null }),
  consumeRunsFilter: (s) => (s.runsFilter === null ? s : { ...s, runsFilter: null }),
  clearHighlight: (s) => (s.highlight === null ? s : { ...s, highlight: null }),
};

export function navReducer(s: NavState, a: NavAction): NavState {
  return (transitions[a.type] as (s: NavState, a: NavAction) => NavState)(s, a);
}
