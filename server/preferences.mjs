// The host preferences file (preferences.json in the config home): the one store of the board language.
// The board's Settings write it. The config resolver reads it as the `host` layer (report.language). One parser serves both.
import fs from "node:fs";
import path from "node:path";
import { firstLine } from "../shared/helpers.mjs";
import { ignore } from "../shared/ignore.mjs";
import { preferencesPath } from "./apm-paths.mjs";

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

// { language, file, error }: a missing or invalid file gives language null. `error` is set for invalid JSON only.
export function readPreferences(env = process.env) {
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

// Writes `language`, keeps the other keys, and replaces the file in one rename so a reader never sees half of it.
export function writePreferences(env = process.env, { language }) {
  if (!isLanguageTag(language)) throw new Error(`not a language tag: ${JSON.stringify(language)}`);
  const file = preferencesPath(env);
  let kept = {};
  try {
    kept = parsePreferences(fs.readFileSync(file, "utf8")).data ?? {};
  } catch (e) {
    // Only a missing file starts empty. Any other read error fails the write, so the other keys are never dropped.
    if (e?.code !== "ENOENT") throw e;
    ignore("no preferences file yet: start with an empty object", e);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify({ ...kept, language }, null, 2)}\n`);
    fs.renameSync(temp, file);
  } catch (e) {
    fs.rmSync(temp, { force: true });
    throw e;
  }
  return { language, file };
}
