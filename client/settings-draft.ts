// The Settings form's draft (client/SettingsView.tsx BoardSettings): the edited values, their errors and the keys that
// remount the uncontrolled text fields. Save and Discard both load a full set of values, so one reducer holds them.
// Pure: no React here, so node tests it.
import type { Settings } from "../shared/contracts.ts";
import { resolveTimeZone } from "../shared/time-zone.mjs";

type DraftValues = {
  ghUser: string;
  ghPath: string;
  repos: string[];
  requests: Settings["requests"];
  // Only Notifications of the webhook keys: the rest belong to the Live updates flow, which saves them on its own.
  notify: boolean;
  sidebar: Settings["sidebar"];
  web: Settings["web"];
};
export type TimeZoneDraft = { kind: "clean" } | { kind: "edit"; value: string } | { kind: "reset" };
type TimeZoneCurrent = { zone: string; host: string; stored: boolean };
export type TimeZonePatch = { timeZone: string | null };
type DraftErrors = Partial<Record<"repos" | "ghUser" | "ghPath" | "webHost" | "webPort" | "timeZone" | "other", string>>;
export type Draft = DraftValues & {
  timeZone: TimeZoneDraft;
  // Bumped by each load: the text fields are uncontrolled, so a new key shows the loaded values.
  gen: number;
  // Bumped when the Time zone field must remount (reset to host default, discard, or save).
  tzGen: number;
  errors: DraftErrors;
};

export type DraftAction =
  | { [K in keyof DraftValues]: { type: "edit"; field: K; value: DraftValues[K] } }[keyof DraftValues]
  | { type: "editTimeZone"; value: string; currentZone?: string }
  | { type: "resetTimeZone"; stored: boolean }
  | { type: "clearTimeZone" }
  | { type: "invalid"; errors: DraftErrors }
  | { type: "clearErrors" }
  // The saved values after a Save (normalized by the save), or the stored ones on Discard.
  | { type: "load"; settings: Pick<Settings, "ghUser" | "ghPath" | "repos" | "requests" | "sidebar" | "webhook" | "web">; keepTimeZone?: boolean; errors?: DraftErrors };

const CLEAN_TZ: TimeZoneDraft = { kind: "clean" };

export const isValidTimeZone = (value: string): boolean => {
  const trimmed = value.trim();
  return trimmed.length > 0 && !resolveTimeZone(trimmed).warning;
};

export const timeZoneDirty = (tz: TimeZoneDraft, current: TimeZoneCurrent | null): boolean => {
  if (!current) return false;
  if (tz.kind === "clean") return false;
  if (tz.kind === "reset") return current.stored;
  return tz.value.trim() !== current.zone;
};

export const timeZonePatch = (tz: TimeZoneDraft, current: TimeZoneCurrent | null): TimeZonePatch | null => {
  if (!timeZoneDirty(tz, current)) return null;
  if (tz.kind === "reset") return { timeZone: null };
  if (tz.kind === "edit") return { timeZone: tz.value.trim() };
  return null;
};

// Number of unsaved edits in Board preferences and Time zone: one per changed field, plus one when Time zone is dirty.
export function boardDraftCount(
  saved: Pick<Settings, "repos" | "ghUser" | "ghPath" | "requests" | "webhook" | "sidebar" | "web">,
  draft: Pick<Draft, "repos" | "ghUser" | "ghPath" | "requests" | "notify" | "sidebar" | "web" | "timeZone">,
  tzCurrent: TimeZoneCurrent | null,
): number {
  let n = 0;
  if (saved.repos.join("\n") !== draft.repos.join("\n")) n++;
  if (saved.sidebar !== draft.sidebar) n++;
  if (saved.webhook.notify !== draft.notify) n++;
  if (saved.web.enabled !== draft.web.enabled) n++;
  if (saved.web.host !== draft.web.host) n++;
  if (saved.web.port !== draft.web.port) n++;
  if (saved.web.allowPublic !== draft.web.allowPublic) n++;
  if (saved.requests.provider !== draft.requests.provider) n++;
  if (saved.requests.model !== draft.requests.model) n++;
  if (saved.ghUser !== draft.ghUser) n++;
  if (saved.ghPath !== draft.ghPath) n++;
  if (timeZoneDirty(draft.timeZone, tzCurrent)) n++;
  return n;
}

export type SettingsDirty = { leave: number; repoSwitch: number };
// Leaving Settings drops both drafts (Board preferences + Time zone + Run settings); switching repository remounts only Run settings.
export function settingsDirtyCounts(board: number, runs: number): SettingsDirty {
  return { leave: board + runs, repoSwitch: runs };
}

const valuesOf = (settings: Extract<DraftAction, { type: "load" }>["settings"]): DraftValues => ({
  ghUser: settings.ghUser, ghPath: settings.ghPath, repos: settings.repos, requests: settings.requests, notify: settings.webhook.notify, sidebar: settings.sidebar, web: settings.web,
});

export const initialDraft = (settings: Extract<DraftAction, { type: "load" }>["settings"]): Draft => ({ ...valuesOf(settings), timeZone: CLEAN_TZ, gen: 0, tzGen: 0, errors: {} });

export function draftReducer(s: Draft, a: DraftAction): Draft {
  switch (a.type) {
    // A new account, gh path or web value drops the error shown beside it.
    case "edit":
      if (a.field === "ghUser" || a.field === "ghPath") return { ...s, [a.field]: a.value, errors: { ...s.errors, [a.field]: undefined } };
      if (a.field === "web") return { ...s, web: a.value, errors: { ...s.errors, webHost: undefined, webPort: undefined } };
      return { ...s, [a.field]: a.value };
    case "editTimeZone":
      return {
        ...s,
        timeZone: a.currentZone !== undefined && a.value.trim() === a.currentZone ? CLEAN_TZ : { kind: "edit", value: a.value },
        errors: { ...s.errors, timeZone: undefined },
      };
    case "resetTimeZone":
      return { ...s, timeZone: a.stored ? { kind: "reset" } : CLEAN_TZ, tzGen: s.tzGen + 1, errors: { ...s.errors, timeZone: undefined } };
    case "clearTimeZone":
      return { ...s, timeZone: CLEAN_TZ, tzGen: s.tzGen + 1, errors: { ...s.errors, timeZone: undefined } };
    case "invalid":
      return { ...s, errors: a.errors };
    case "clearErrors":
      return { ...s, errors: {} };
    case "load":
      return {
        ...valuesOf(a.settings),
        timeZone: a.keepTimeZone ? s.timeZone : CLEAN_TZ,
        gen: s.gen + 1,
        tzGen: a.keepTimeZone ? s.tzGen : s.tzGen + 1,
        errors: a.errors ?? {},
      };
  }
}
