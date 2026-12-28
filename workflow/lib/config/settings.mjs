// settings.yml of the config home lives in server/settings.mjs, because the board plugin (server/preferences.mjs) writes
// the board language there and the plugin build accepts no import from workflow/. This module keeps the old path.
export * from "../../../server/settings.mjs";
