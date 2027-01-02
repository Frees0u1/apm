// Pure helpers for the apm-config view of scripts/screenshots/run.mjs.
// The run settings open from one of three places, newest first. run.mjs tries a place only when the one before it is missing.
export const CONFIG_OPENERS = ["agents-lite-change", "profile-row", "settings-pane"];

// What the view shows after the opener ran: the Run settings section of Settings (new refs), the page heading of the APM
// configuration page (earlier refs), or the selected APM tab of the Settings pane (oldest refs).
// "missing" means the run fails: the picture would show another view.
export function configCaptureResult({ settingsRuns = false, pageHeading, legacyPane }) {
  if (settingsRuns) return "settings";
  if (pageHeading) return "page";
  if (legacyPane) return "legacy";
  return "missing";
}
