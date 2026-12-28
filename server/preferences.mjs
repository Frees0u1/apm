// The board language. Its store is `report.language` in settings.yml of the config home (P9 of workflow/spec/config.md).
// The board's Settings write it. While the old preferences.json exists, it is read as a fallback and kept in step: the
// config resolver reads it as the `host` layer (report.language), and an older apm-flow reads only that file.
import fs from "node:fs";
import path from "node:path";
import { editSettings, parseSettings, withSettingsLock } from "./settings.mjs";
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

// The board language: { language, file, error }. The order is the one of the resolver `host` layer, so the board and the
// reports always show one language: while preferences.json exists, it alone decides (null when it holds no valid tag).
// Without that file, report.language of settings.yml decides. Invalid YAML or JSON gives null and never throws.
// `file` and `error` describe preferences.json.
export function readPreferences(env = process.env) {
  const old = readPreferencesFile(env);
  if (fs.existsSync(old.file)) return old;
  const language = parseSettings(env).raw?.report?.language;
  return isLanguageTag(language) ? { ...old, language } : old;
}

// Writes `language` to report.language of settings.yml (keeps comments and other keys, one atomic rename, under the
// settings lock). While preferences.json exists, it also sets its `language`, keeps its other keys and replaces it in one
// rename. A missing preferences.json is not created. Nothing is written when the tag, the YAML or the old file is refused.
export function writePreferences(env = process.env, { language }) {
  if (!isLanguageTag(language)) throw new Error(`not a language tag: ${JSON.stringify(language)}`);
  const file = preferencesPath(env);
  return withSettingsLock(env, () => {
    let kept = null;
    try {
      kept = parsePreferences(fs.readFileSync(file, "utf8")).data ?? {};
    } catch (e) {
      // Only a missing file is skipped. Any other read error fails the write, so the other keys are never dropped.
      if (e?.code !== "ENOENT") throw e;
      ignore("no preferences file: settings.yml alone holds the language", e);
    }
    const { file: store } = editSettings({ "report.language": language }, { env, locked: true });
    if (kept) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(temp, `${JSON.stringify({ ...kept, language }, null, 2)}\n`);
        fs.renameSync(temp, file);
      } catch (e) {
        fs.rmSync(temp, { force: true });
        throw e;
      }
    }
    return { language, file: store };
  });
}
