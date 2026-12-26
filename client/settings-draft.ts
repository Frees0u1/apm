// The Settings form's draft (client/SettingsView.tsx BoardSettings): the edited values, their errors and the key that
// remounts the uncontrolled text fields. Save and Discard both load a full set of values, so one reducer holds them.
// Pure: no React here, so node tests it.
import type { Settings } from "../shared/contracts.ts";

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
type DraftErrors = Partial<Record<"repos" | "ghUser" | "ghPath" | "webHost" | "webPort" | "other", string>>;
export type Draft = DraftValues & {
  // Bumped by each load: the text fields are uncontrolled, so a new key shows the loaded values.
  gen: number;
  errors: DraftErrors;
};

export type DraftAction =
  | { [K in keyof DraftValues]: { type: "edit"; field: K; value: DraftValues[K] } }[keyof DraftValues]
  | { type: "invalid"; errors: DraftErrors }
  | { type: "clearErrors" }
  // The saved values after a Save (normalized by the save), or the stored ones on Discard.
  | { type: "load"; settings: Pick<Settings, "ghUser" | "ghPath" | "repos" | "requests" | "sidebar" | "webhook" | "web"> };

const valuesOf = (settings: Extract<DraftAction, { type: "load" }>["settings"]): DraftValues => ({
  ghUser: settings.ghUser, ghPath: settings.ghPath, repos: settings.repos, requests: settings.requests, notify: settings.webhook.notify, sidebar: settings.sidebar, web: settings.web,
});

export const initialDraft = (settings: Extract<DraftAction, { type: "load" }>["settings"]): Draft => ({ ...valuesOf(settings), gen: 0, errors: {} });

export function draftReducer(s: Draft, a: DraftAction): Draft {
  switch (a.type) {
    // A new account, gh path or web board value drops the error shown beside it.
    case "edit":
      if (a.field === "ghUser" || a.field === "ghPath") return { ...s, [a.field]: a.value, errors: { ...s.errors, [a.field]: undefined } };
      if (a.field === "web") return { ...s, web: a.value, errors: { ...s.errors, webHost: undefined, webPort: undefined } };
      return { ...s, [a.field]: a.value };
    case "invalid":
      return { ...s, errors: a.errors };
    case "clearErrors":
      return { ...s, errors: {} };
    case "load":
      return { ...valuesOf(a.settings), gen: s.gen + 1, errors: {} };
  }
}
