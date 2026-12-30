// The board language. Its store is `report.language` in settings.yml of the config home (P9 of workflow/spec/config.md).
import fs from "node:fs";
import { editSettings, parseSettings, withSettingsLock } from "./settings.mjs";
import { firstLine } from "../shared/helpers.mjs";
import { preferencesPath, settingsPath } from "./apm-paths.mjs";
import { hostTimeZone, resolveTimeZone } from "../shared/time-zone.mjs";

const LANGUAGE_TAG = /^[a-z]{2,3}(-[A-Za-z0-9]+)*$/;

export const isLanguageTag = (value) => typeof value === "string" && LANGUAGE_TAG.test(value);

// Parses the file text. `data` is the whole object (other keys included), or null when the text is not a JSON object.
// `error` is the first line of a JSON error, or null.
export function parsePreferences(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return { language: null, data: null, error: firstLine(e) };
  }
  const object = data && typeof data === "object" && !Array.isArray(data) ? data : null;
  return { language: isLanguageTag(object?.language) ? object.language : null, data: object, error: null };
}

// The old file alone: { language, file, error }. A missing or invalid file gives language null. `error` is set for invalid JSON only.
// The config resolver uses this for its `host` layer.
export function readPreferencesFile(env = process.env) {
  const file = preferencesPath(env);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { language: null, file, error: null };
  }
  const { language, error } = parsePreferences(text);
  return { language, file, error };
}

// Check the old tag only to warn. The board always uses settings.yml.
export function readPreferences(env = process.env) {
  const { raw, error } = parseSettings(env);
  const language = raw?.report?.language;
  const needsMigration = !error && language === undefined && readPreferencesFile(env).language !== null;
  return { language: isLanguageTag(language) ? language : null, file: settingsPath(env), error: error ?? null, ...(needsMigration && { needsMigration }) };
}

// The time zone of the host: { timeZone, hostTimeZone, timeZoneSource }. report.timeZone of settings.yml decides when it
// holds a valid zone ("settings"); an absent or invalid key gives the host zone ("host-zone"). Never throws.
export function readTimeZone(env = process.env) {
  const { timeZone, source } = resolveTimeZone(parseSettings(env).raw?.report?.timeZone);
  return { timeZone, hostTimeZone: hostTimeZone(), timeZoneSource: source };
}

// Patch only the named keys in settings.yml. A null time zone removes the key.
export function writePreferences(env = process.env, { language, timeZone }) {
  if (language === undefined && timeZone === undefined) throw new Error("not a language tag: undefined. Give a language or a time zone to save.");
  if (language !== undefined && !isLanguageTag(language)) throw new Error(`not a language tag: ${JSON.stringify(language)}`);
  if (timeZone !== undefined && timeZone !== null && resolveTimeZone(timeZone).source !== "settings") {
    throw new Error(`not a time zone: ${JSON.stringify(timeZone)}. Use an IANA name such as Europe/Berlin, or UTC.`);
  }
  return withSettingsLock(env, () => {
    const changes = {};
    if (language !== undefined) changes["report.language"] = language;
    if (timeZone !== undefined) changes["report.timeZone"] = timeZone;
    const { file: store } = editSettings(changes, { env, locked: true });
    return { language, file: store };
  });
}
