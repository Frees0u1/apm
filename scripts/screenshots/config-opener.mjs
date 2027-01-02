// Pure helpers for the apm-config view of scripts/screenshots/run.mjs.
// The APM configuration page opens from one of three places, newest first. run.mjs tries a place only when the one before it is missing.
export const CONFIG_OPENERS = ["agents-lite-change", "profile-row", "settings-pane"];

// What the page shows after the opener ran: the page heading (new refs), or the selected APM tab of the Settings pane (old refs).
// "missing" means the run fails: the picture would show another view.
export function configCaptureResult({ pageHeading, legacyPane }) {
  if (pageHeading) return "page";
  if (legacyPane) return "legacy";
  return "missing";
}
