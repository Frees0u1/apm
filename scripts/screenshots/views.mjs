// Schema validation and step runner for scripts/screenshots/views.json: the steps that open each --views view.
// This module is a core contract file (scripts/screenshots/*.mjs); views.json is pure data and is not. The step kinds are the
// closed vocabulary of frames.mjs (shared with frames.json): a view cannot navigate, evaluate, or touch a file, the network
// or a process. Logic that the step kinds cannot express is a named builtin in run.mjs.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { runSteps, validateSteps } from "./frames.mjs";

const VIEWS_PATH = fileURLToPath(new URL("./views.json", import.meta.url));

const IDENT_RE = /^[a-z0-9-]+$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);
const ALLOWED_TOP_KEYS = new Set(["v", "views"]);
const ALLOWED_VIEW_KEYS = new Set(["page", "fresh", "resetAfter", "builtin", "steps"]);
const VIEW_BUILTINS = Object.freeze(["apm-config", "in-flight", "recently-merged", "review-sheet-images", "review-sheet-viewer"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validateViewDef(def, ctx) {
  if (!isPlainObject(def)) throw new Error(`${ctx}: view definition must be an object`);
  for (const key of Object.keys(def)) {
    if (UNSAFE_KEYS.has(key) || !ALLOWED_VIEW_KEYS.has(key)) throw new Error(`${ctx}: unknown key "${key}"`);
  }
  if (def.page !== "board") throw new Error(`${ctx}.page: must be "board"`);
  for (const flag of ["fresh", "resetAfter"]) {
    if (flag in def && typeof def[flag] !== "boolean") throw new Error(`${ctx}.${flag}: must be a boolean`);
  }
  if (!("builtin" in def) && !("steps" in def)) throw new Error(`${ctx}: must set "builtin" or "steps"`);
  if ("builtin" in def && !VIEW_BUILTINS.includes(def.builtin)) {
    throw new Error(`${ctx}.builtin: unsupported builtin "${String(def.builtin)}"`);
  }
  // A view takes no pictures of its own (shoot, holdButton): run.mjs takes the one picture of a view.
  if ("steps" in def) validateSteps(def.steps, def.page, `${ctx}.steps`, { deny: ["shoot", "holdButton"] });
}

export function validateViews(data) {
  if (!isPlainObject(data)) throw new Error("views.json: root must be an object");
  for (const key of Object.keys(data)) {
    if (UNSAFE_KEYS.has(key) || !ALLOWED_TOP_KEYS.has(key)) throw new Error(`views.json: unknown key "${key}"`);
  }
  if (data.v !== 1) throw new Error(`views.json: expected v=1, got ${String(data.v)}`);
  if (!isPlainObject(data.views)) throw new Error("views.json: views must be an object");
  const names = Object.keys(data.views);
  if (names.length === 0) throw new Error("views.json: views must not be empty");
  const views = Object.create(null);
  for (const name of names) {
    if (UNSAFE_KEYS.has(name) || !IDENT_RE.test(name)) throw new Error(`views.json: invalid view name "${name}"`);
    validateViewDef(data.views[name], `views.${name}`);
    views[name] = data.views[name];
  }
  return { names, views };
}

export function loadViews(filePath = VIEWS_PATH) {
  return validateViews(JSON.parse(fs.readFileSync(filePath, "utf8")));
}

// Runs the data steps of one view. The caller runs the builtin first (if the view has one) and handles `fresh` and `resetAfter`
// with `reloadPage`, because it owns the page.
export async function runViewSteps(page, def, options) {
  if (def.steps) await runSteps(page, def.steps, { ...options, patient: true });
}
