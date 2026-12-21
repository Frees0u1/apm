import type { Settings } from "../shared/contracts";

// The gh login read (whoami) and what the board does while it is unanswered. Pure, so node tests cover it
// (Screen.tsx cannot be rendered there).

// pending: no answer yet. failed: the read failed and holds no data. signed-out: answered with no user. signed-in: answered with a user.
export type LoginState = "pending" | "failed" | "signed-out" | "signed-in";

export function loginState(q: { data?: { user: string | null } | undefined; isError: boolean }): LoginState {
  if (q.data) return q.data.user ? "signed-in" : "signed-out";
  return q.isError ? "failed" : "pending";
}

// The login read counts against the PR list when it failed, when its last refetch failed although an earlier answer
// is kept, when the answer carries an error, and when it says nobody is signed in.
export function loginHeld(q: { data?: { user: string | null; error: string | null } | undefined; isError: boolean }): boolean {
  return loginState(q) === "failed" || q.isError || !!q.data?.error || (!!q.data && !q.data.user);
}

// The full PR list (and its review actions) shows only while none of these holds. `retrying` stays set from a press of
// Retry until the retried list has answered, so a login that recovers first does not bring back the rows of an older read.
export const listHeld = (a: { listError: boolean; loginHeld: boolean; retrying: boolean }): boolean => a.listError || a.loginHeld || a.retrying;

export type SettingsStatus = "loading" | "ready" | "error" | "invalid";
export type BoardGate = "loading" | "settings-error" | "login-failed" | "onboarding" | "board";

// What the screen shows. With repositories configured the board draws as soon as the settings are read: a pending login
// does not hold it back. Onboarding needs the login (Connect needs it), so it still waits.
export function boardGate(store: SettingsStatus, login: LoginState, configured: boolean): BoardGate {
  if (store === "loading") return "loading";
  if (store === "error" || store === "invalid") return "settings-error";
  // A configured board is reachable when the login read fails: it shows its error and a Retry where the login is needed.
  if (login === "failed" && !configured) return "login-failed";
  if (login === "pending" && !configured) return "loading";
  return configured ? "board" : "onboarding";
}

// Plugin settings as loaded, the gh login, and a save that throws so mutations can show why it failed.
export type ConfigData = { settings: Settings; login: LoginState; user: string | null; error: string | null; save(next: Settings): Promise<void> };
