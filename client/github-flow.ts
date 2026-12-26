import type { GhAccountsResult } from "../shared/contracts";
import type { Translate } from "./i18n/index.ts";
import type { LoginState } from "./login";

// What the GitHub group of Settings shows (docs/design.md 2.4.2). Pure, so node tests cover every branch.
//   loading: the account list has not answered. single: one account, nothing to choose. choose: an Account picker.
//   typed: this gh cannot list accounts as JSON, so a typed login. signed-out: no account. missing: no gh at the path.
export type GithubKind = "loading" | "single" | "choose" | "typed" | "signed-out" | "missing";

// `saved` is the stored ghUser: the choice shows or hides by what is saved, so picking the active account never makes the picker vanish.
export function githubKind(result: GhAccountsResult | undefined, saved: string, login: LoginState): GithubKind {
  if (!result) return login === "signed-out" ? "signed-out" : "loading";
  if (result.missing) return "missing";
  if (!result.json) return !result.accounts.length && login === "signed-out" ? "signed-out" : "typed";
  // An error with no account listed (offline: gh could not check) says nothing about being signed out.
  if (!result.accounts.length) return result.error && login !== "signed-out" ? "single" : "signed-out";
  // An error beside some accounts means the list may be incomplete: a saved account missing from it is not proof it is signed out.
  if (result.accounts.length >= 2 || (saved && !result.error && !result.accounts.some((a) => a.login === saved))) return "choose";
  return "single";
}

export type AccountRow = { login: string; active: boolean; current: boolean; signedOut: boolean };

// The picker rows. The first stores "" (gh's active account). A chosen account that is no longer signed in stays as a selected row.
export function accountRows(accounts: GhAccountsResult["accounts"], chosen: string): { useActive: { current: boolean }; accounts: AccountRow[] } {
  const rows = accounts.map((a) => ({ login: a.login, active: a.active, current: a.login === chosen, signedOut: false }));
  if (chosen && !rows.some((r) => r.current)) rows.unshift({ login: chosen, active: false, current: true, signedOut: true });
  return { useActive: { current: chosen === "" }, accounts: rows };
}

// The error beside the choice for a saved account that is no longer signed in.
export const staleAccountError = (result: GhAccountsResult | undefined, saved: string, t: Translate): string | null =>
  result?.json && !result.error && result.accounts.length && saved && !result.accounts.some((a) => a.login === saved) ? t("shell.staleAccount", { user: saved }) : null;

// Where a refused Save shows: a repository gh cannot read is the account's or the path's fault when either changed from what is saved.
export function refusedField(saved: { ghUser: string; ghPath: string }, draft: { ghUser: string; ghPath: string }): "ghUser" | "ghPath" | "repos" {
  if (draft.ghUser !== saved.ghUser) return "ghUser";
  if (draft.ghPath !== saved.ghPath) return "ghPath";
  return "repos";
}
