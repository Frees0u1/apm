// Schema validation and closed-vocabulary step runner for scripts/screenshots/frames.json.
// This module is a core contract file (scripts/screenshots/*.mjs); frames.json is pure data.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ignore } from "../../shared/ignore.mjs";
import { patternFromTemplate, trPage } from "./lang.mjs";

const FRAMES_PATH = fileURLToPath(new URL("./frames.json", import.meta.url));

const IDENT_RE = /^[a-z0-9-]+$/;
const SAFE_SUFFIX_RE = /^[\p{L}\p{M}\p{N} -]+$/u;
const I18N_KEY_RE = /^[a-zA-Z0-9._-]+$/;
const VAR_KEY_RE = /^[a-zA-Z0-9_]+$/;
const SLOT_TOKEN_RE = /^__[A-Z0-9_]+__$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf"]);

const ALLOWED_TOP_KEYS = new Set(["v", "frames"]);
const ALLOWED_FRAME_KEYS = new Set(["page", "scenario", "state", "then", "wideOnly", "outputSuffixFromArg", "builtin", "steps"]);
const ALLOWED_PAGES = new Set(["board", "agents"]);
const ALLOWED_BUILTINS = new Set(["day-change", "image-viewer", "move"]);
const ALLOWED_ARGS = new Set(["from", "to"]);
const ALLOWED_WHEN = new Set(["compact", "wide"]);
const ALLOWED_MATCH_MODES = new Set(["exact", "prefix", "contains"]);
const ALLOWED_ROLES = new Set(["button", "tab", "link", "heading", "dialog", "checkbox", "radio", "menuitem", "option", "switch", "textbox"]);
const ALLOWED_KEYS = new Set(["Escape", "Enter", "Tab", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Backspace", "Home", "End"]);
const SLOT_PATTERNS = { digits: "\\d+", any: ".*" };

const MAX_STEPS = 50;
const MAX_SHOOT_COUNT = 120;
const MAX_HOLD_FRAMES = 60;
const MAX_WAIT_MS = 10000;
const MAX_TEXT_LEN = 200;
const MAX_FILL_LEN = 500;
const STEP_TIMEOUT_MS = 3000;

const STEP_KEYS = {
  shoot: new Set(["op", "count", "when", "whenArg"]),
  wait: new Set(["op", "ms", "when", "whenArg"]),
  press: new Set(["op", "key", "when", "whenArg"]),
  tab: new Set(["op", "name", "arg", "default", "when", "whenArg"]),
  clickRole: new Set(["op", "role", "name", "optional", "when", "whenArg"]),
  scrollRole: new Set(["op", "role", "name", "optional", "when", "whenArg"]),
  clickLabel: new Set(["op", "label", "optional", "when", "whenArg"]),
  waitLabel: new Set(["op", "label", "when", "whenArg"]),
  fillLabel: new Set(["op", "label", "value", "when", "whenArg"]),
  clickText: new Set(["op", "text", "optional", "when", "whenArg"]),
  holdButton: new Set(["op", "name", "downFrames", "upFrames", "when", "whenArg"]),
  ensureNewRequest: new Set(["op", "when", "whenArg"]),
  harnessNext: new Set(["op", "when", "whenArg"]),
};

const optionalStep = (e) => ignore("optional UI step; the shot shows the view as it is when the control is missing", e);

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function assertAllowedKeys(obj, allowed, ctx) {
  for (const key of Object.keys(obj)) {
    if (UNSAFE_KEYS.has(key) || !allowed.has(key)) {
      throw new Error(`${ctx}: unknown key "${key}"`);
    }
  }
}

function assertBoundedInt(value, min, max, ctx) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${ctx}: expected integer between ${min} and ${max}`);
  }
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f) return true;
  }
  return false;
}

function assertSafeText(value, maxLen, ctx) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLen) {
    throw new Error(`${ctx}: expected non-empty string (max ${maxLen} chars)`);
  }
  if (hasControlChar(value)) {
    throw new Error(`${ctx}: control characters are not allowed`);
  }
}

function assertEnum(value, allowed, ctx, message) {
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new Error(`${ctx}: ${message}`);
  }
}

function validateI18n(i18n, ctx) {
  if (!isPlainObject(i18n)) throw new Error(`${ctx}: must be an object`);
  assertAllowedKeys(i18n, new Set(["key", "fallback", "vars"]), ctx);
  if (typeof i18n.key !== "string" || !I18N_KEY_RE.test(i18n.key) || i18n.key.length > 100) {
    throw new Error(`${ctx}.key: invalid i18n key`);
  }
  assertSafeText(i18n.fallback, MAX_TEXT_LEN, `${ctx}.fallback`);
  if (!("vars" in i18n)) return;
  if (!isPlainObject(i18n.vars)) throw new Error(`${ctx}.vars: must be an object`);
  for (const [k, v] of Object.entries(i18n.vars)) {
    if (UNSAFE_KEYS.has(k) || !VAR_KEY_RE.test(k)) {
      throw new Error(`${ctx}.vars.${k}: invalid variable name`);
    }
    if (typeof v === "string") {
      assertSafeText(v, 100, `${ctx}.vars.${k}`);
    } else if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new Error(`${ctx}.vars.${k}: expected string or finite number`);
    }
  }
}

function countSlotOccurrences(text, slots) {
  let total = 0;
  for (const token of Object.keys(slots)) {
    let idx = 0;
    while ((idx = text.indexOf(token, idx)) !== -1) {
      total++;
      idx += token.length;
    }
  }
  return total;
}

function validateSlots(slots, ctx, templateText) {
  if (!isPlainObject(slots)) throw new Error(`${ctx}: must be an object`);
  const entries = Object.entries(slots);
  if (entries.length === 0) throw new Error(`${ctx}: must not be empty`);
  if (entries.length > 1) throw new Error(`${ctx}: matcher allows at most 1 placeholder occurrence`);
  for (const [token, kind] of entries) {
    if (UNSAFE_KEYS.has(token) || !SLOT_TOKEN_RE.test(token)) {
      throw new Error(`${ctx}.${token}: invalid placeholder token`);
    }
    if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(SLOT_PATTERNS, kind)) {
      throw new Error(`${ctx}.${token}: kind must be "digits" or "any"`);
    }
  }
  if (countSlotOccurrences(templateText, slots) > 1) {
    throw new Error(`${ctx}: matcher allows at most 1 placeholder occurrence`);
  }
}

function validateMatcher(matcher, ctx) {
  if (!isPlainObject(matcher)) throw new Error(`${ctx}: matcher must be an object`);
  assertAllowedKeys(matcher, new Set(["text", "i18n", "match", "slots", "anchored"]), ctx);
  if (("text" in matcher) === ("i18n" in matcher)) {
    throw new Error(`${ctx}: matcher must set exactly one of "text" or "i18n"`);
  }
  if ("text" in matcher) assertSafeText(matcher.text, MAX_TEXT_LEN, `${ctx}.text`);
  if ("i18n" in matcher) validateI18n(matcher.i18n, `${ctx}.i18n`);
  if ("match" in matcher) {
    assertEnum(matcher.match, ALLOWED_MATCH_MODES, `${ctx}.match`, "must be one of exact, prefix, contains");
    if ("slots" in matcher) throw new Error(`${ctx}: "match" cannot be combined with "slots"`);
  }
  if ("slots" in matcher) {
    const templateText = "text" in matcher ? matcher.text : matcher.i18n.fallback;
    validateSlots(matcher.slots, `${ctx}.slots`, templateText);
  }
  if ("anchored" in matcher) {
    if (typeof matcher.anchored !== "boolean") throw new Error(`${ctx}.anchored: must be a boolean`);
    if (!("slots" in matcher)) throw new Error(`${ctx}.anchored: only allowed with "slots"`);
  }
}

function validateTabStep(step, ctx) {
  if (("name" in step) === ("arg" in step)) {
    throw new Error(`${ctx}: tab must set exactly one of "name" or "arg"`);
  }
  if ("name" in step) {
    assertSafeText(step.name, 60, `${ctx}.name`);
    if ("default" in step) throw new Error(`${ctx}.default: only allowed with "arg"`);
    return;
  }
  assertEnum(step.arg, ALLOWED_ARGS, `${ctx}.arg`, 'must be "from" or "to"');
  if ("default" in step) assertSafeText(step.default, 60, `${ctx}.default`);
}

function validateRoleStep(step, ctx) {
  assertEnum(step.role, ALLOWED_ROLES, `${ctx}.role`, `unsupported role "${String(step.role)}"`);
  validateMatcher(step.name, `${ctx}.name`);
}

const STEP_VALIDATORS = {
  shoot: (step, _page, ctx) => assertBoundedInt(step.count, 1, MAX_SHOOT_COUNT, `${ctx}.count`),
  wait: (step, _page, ctx) => assertBoundedInt(step.ms, 1, MAX_WAIT_MS, `${ctx}.ms`),
  press: (step, _page, ctx) => assertEnum(step.key, ALLOWED_KEYS, `${ctx}.key`, `unsupported key "${String(step.key)}"`),
  tab: (step, _page, ctx) => validateTabStep(step, ctx),
  clickRole: (step, _page, ctx) => validateRoleStep(step, ctx),
  scrollRole: (step, _page, ctx) => validateRoleStep(step, ctx),
  clickLabel: (step, _page, ctx) => validateMatcher(step.label, `${ctx}.label`),
  waitLabel: (step, _page, ctx) => validateMatcher(step.label, `${ctx}.label`),
  fillLabel: (step, _page, ctx) => {
    validateMatcher(step.label, `${ctx}.label`);
    assertSafeText(step.value, MAX_FILL_LEN, `${ctx}.value`);
  },
  clickText: (step, _page, ctx) => validateMatcher(step.text, `${ctx}.text`),
  holdButton: (step, _page, ctx) => {
    validateMatcher(step.name, `${ctx}.name`);
    assertBoundedInt(step.downFrames, 1, MAX_HOLD_FRAMES, `${ctx}.downFrames`);
    assertBoundedInt(step.upFrames, 1, MAX_HOLD_FRAMES, `${ctx}.upFrames`);
  },
  ensureNewRequest: (_step, page, ctx) => {
    if (page !== "board") throw new Error(`${ctx}: ensureNewRequest is only allowed on board pages`);
  },
  harnessNext: (_step, page, ctx) => {
    if (page !== "agents") throw new Error(`${ctx}: harnessNext is only allowed on agents pages`);
  },
};

function validateStep(step, page, ctx) {
  if (!isPlainObject(step)) throw new Error(`${ctx}: step must be an object`);
  if (typeof step.op !== "string" || !Object.prototype.hasOwnProperty.call(STEP_KEYS, step.op)) {
    throw new Error(`${ctx}: unknown step op "${String(step.op)}"`);
  }
  assertAllowedKeys(step, STEP_KEYS[step.op], ctx);
  if ("when" in step) assertEnum(step.when, ALLOWED_WHEN, `${ctx}.when`, 'must be "compact" or "wide"');
  if ("whenArg" in step) assertEnum(step.whenArg, ALLOWED_ARGS, `${ctx}.whenArg`, 'must be "from" or "to"');
  if ("optional" in step && typeof step.optional !== "boolean") {
    throw new Error(`${ctx}.optional: must be a boolean`);
  }
  STEP_VALIDATORS[step.op](step, page, ctx);
}

function assertPageIdent(def, field, requiredPage, ctx) {
  if (!(field in def)) return;
  if (def.page !== requiredPage) throw new Error(`${ctx}.${field}: only allowed on ${requiredPage} pages`);
  if (typeof def[field] !== "string" || !IDENT_RE.test(def[field])) {
    throw new Error(`${ctx}.${field}: must match /^[a-z0-9-]+$/`);
  }
}

function validateOutputSuffix(spec, ctx) {
  if (!isPlainObject(spec)) throw new Error(`${ctx}: must be an object`);
  assertAllowedKeys(spec, new Set(["arg", "default"]), ctx);
  assertEnum(spec.arg, ALLOWED_ARGS, `${ctx}.arg`, 'must be "from" or "to"');
  if (typeof spec.default !== "string" || !spec.default.trim() || !SAFE_SUFFIX_RE.test(spec.default) || spec.default.length > 40) {
    throw new Error(`${ctx}.default: invalid suffix default`);
  }
}

function validateFrameDef(def, ctx) {
  if (!isPlainObject(def)) throw new Error(`${ctx}: frame definition must be an object`);
  assertAllowedKeys(def, ALLOWED_FRAME_KEYS, ctx);
  assertEnum(def.page, ALLOWED_PAGES, `${ctx}.page`, 'must be "board" or "agents"');
  assertPageIdent(def, "scenario", "board", ctx);
  assertPageIdent(def, "state", "agents", ctx);
  assertPageIdent(def, "then", "agents", ctx);
  if ("wideOnly" in def && typeof def.wideOnly !== "boolean") {
    throw new Error(`${ctx}.wideOnly: must be a boolean`);
  }
  if ("outputSuffixFromArg" in def) validateOutputSuffix(def.outputSuffixFromArg, `${ctx}.outputSuffixFromArg`);
  if (("builtin" in def) === ("steps" in def)) {
    throw new Error(`${ctx}: must set exactly one of "builtin" or "steps"`);
  }
  if ("builtin" in def) {
    assertEnum(def.builtin, ALLOWED_BUILTINS, `${ctx}.builtin`, `unsupported builtin "${String(def.builtin)}"`);
    return;
  }
  if (!Array.isArray(def.steps) || def.steps.length === 0 || def.steps.length > MAX_STEPS) {
    throw new Error(`${ctx}.steps: expected 1..${MAX_STEPS} steps`);
  }
  def.steps.forEach((step, idx) => validateStep(step, def.page, `${ctx}.steps[${idx}]`));
}

export function validateFrames(data) {
  if (!isPlainObject(data)) throw new Error("frames.json: root must be an object");
  assertAllowedKeys(data, ALLOWED_TOP_KEYS, "frames.json");
  if (data.v !== 1) throw new Error(`frames.json: expected v=1, got ${String(data.v)}`);
  if (!isPlainObject(data.frames)) throw new Error("frames.json: frames must be an object");
  const names = Object.keys(data.frames);
  if (names.length === 0) throw new Error("frames.json: frames must not be empty");

  const frames = Object.create(null);
  for (const name of names) {
    if (UNSAFE_KEYS.has(name) || !IDENT_RE.test(name)) {
      throw new Error(`frames.json: invalid frame name "${name}"`);
    }
    validateFrameDef(data.frames[name], `frames.${name}`);
    frames[name] = data.frames[name];
  }
  return { names, frames };
}

export function loadFrames(filePath = FRAMES_PATH) {
  const raw = fs.readFileSync(filePath, "utf8");
  return validateFrames(JSON.parse(raw));
}

export function frameOutputBase(outDir, name, def, { args = {}, size, theme, reduce = false }) {
  if (!IDENT_RE.test(name)) throw new Error(`Invalid frame name "${name}"`);
  if (!IDENT_RE.test(size)) throw new Error(`Invalid size "${size}"`);
  if (def.page !== "agents" && !IDENT_RE.test(theme)) throw new Error(`Invalid theme "${theme}"`);
  let suffix = "";
  if (def.outputSuffixFromArg) {
    const raw = args[def.outputSuffixFromArg.arg] ?? def.outputSuffixFromArg.default;
    if (typeof raw !== "string" || !raw.trim() || !SAFE_SUFFIX_RE.test(raw) || raw.length > 40) {
      throw new Error(`Invalid --${def.outputSuffixFromArg.arg} value "${String(raw)}"`);
    }
    suffix = `-${raw.toLowerCase()}`;
  }
  const filename = `${name}${suffix}-${size}${def.page === "agents" ? "" : `-${theme}`}${reduce ? "-reduce" : ""}`;
  const resolvedOut = path.resolve(outDir);
  const full = path.resolve(resolvedOut, filename);
  if (path.dirname(full) !== resolvedOut) {
    throw new Error(`Frame output path escapes output directory: ${filename}`);
  }
  return full;
}

async function resolveMatcher(page, matcher, tr) {
  const base = "i18n" in matcher
    ? await tr(page, matcher.i18n.key, matcher.i18n.fallback, matcher.i18n.vars)
    : matcher.text;
  if (matcher.slots) {
    if (countSlotOccurrences(base, matcher.slots) > 1) {
      throw new Error("Matcher allows at most 1 placeholder occurrence");
    }
    const slotExprs = Object.fromEntries(Object.entries(matcher.slots).map(([tok, kind]) => [tok, SLOT_PATTERNS[kind]]));
    return { pattern: patternFromTemplate(base, slotExprs, matcher.anchored ?? true), exact: false };
  }
  if (matcher.match === "prefix") return { pattern: new RegExp(`^${escapeRegExp(base)}`), exact: false };
  if (matcher.match === "exact") return { pattern: base, exact: true };
  return { pattern: base, exact: false };
}

async function clickLocator(locator, optional) {
  if (optional) {
    if (await locator.count()) await locator.click({ timeout: STEP_TIMEOUT_MS }).catch(optionalStep);
    return;
  }
  await locator.click({ timeout: STEP_TIMEOUT_MS });
}

async function roleLocator(page, role, matcher, tr) {
  const { pattern, exact } = await resolveMatcher(page, matcher, tr);
  return page.getByRole(role, exact ? { name: pattern, exact: true } : { name: pattern }).first();
}

async function labelLocator(page, matcher, tr) {
  const { pattern, exact } = await resolveMatcher(page, matcher, tr);
  return (exact ? page.getByLabel(pattern, { exact: true }) : page.getByLabel(pattern)).first();
}

const STEP_HANDLERS = {
  shoot: (step, ctx) => ctx.shoot(step.count),
  wait: (step, ctx) => ctx.page.waitForTimeout(step.ms),
  press: (step, ctx) => ctx.page.keyboard.press(step.key),
  tab: async (step, ctx) => {
    const target = step.name ?? ctx.args[step.arg] ?? step.default;
    if (target) await ctx.tab(target);
  },
  clickRole: async (step, ctx) => {
    const loc = await roleLocator(ctx.page, step.role, step.name, ctx.tr);
    await clickLocator(loc, step.optional);
  },
  scrollRole: async (step, ctx) => {
    const loc = await roleLocator(ctx.page, step.role, step.name, ctx.tr);
    if (step.optional) {
      if (await loc.count()) await loc.scrollIntoViewIfNeeded({ timeout: STEP_TIMEOUT_MS }).catch(optionalStep);
    } else {
      await loc.scrollIntoViewIfNeeded({ timeout: STEP_TIMEOUT_MS });
    }
  },
  clickLabel: async (step, ctx) => {
    const loc = await labelLocator(ctx.page, step.label, ctx.tr);
    await clickLocator(loc, step.optional);
  },
  waitLabel: async (step, ctx) => {
    const loc = await labelLocator(ctx.page, step.label, ctx.tr);
    await loc.waitFor({ timeout: STEP_TIMEOUT_MS });
  },
  fillLabel: async (step, ctx) => {
    const loc = await labelLocator(ctx.page, step.label, ctx.tr);
    await loc.fill(step.value, { timeout: STEP_TIMEOUT_MS });
  },
  clickText: async (step, ctx) => {
    const { pattern, exact } = await resolveMatcher(ctx.page, step.text, ctx.tr);
    const loc = (exact ? ctx.page.getByText(pattern, { exact: true }) : ctx.page.getByText(pattern)).first();
    await clickLocator(loc, step.optional);
  },
  holdButton: async (step, ctx) => {
    const loc = await roleLocator(ctx.page, "button", step.name, ctx.tr);
    await loc.hover();
    await ctx.page.mouse.down();
    await ctx.shoot(step.downFrames);
    await ctx.page.mouse.up();
    await ctx.shoot(step.upFrames);
  },
  ensureNewRequest: (_step, ctx) => ctx.ensureNewRequest(),
  harnessNext: (_step, ctx) => ctx.page.evaluate("window.__next()"),
};

function stepApplies(step, compact, args) {
  if (step.when === "compact" && !compact) return false;
  if (step.when === "wide" && compact) return false;
  if (step.whenArg && !args[step.whenArg]) return false;
  return true;
}

export async function runFrameSteps(page, def, { args = {}, compact = false, shoot, tab, ensureNewRequest, tr = trPage }) {
  const ctx = { page, args, shoot, tab, ensureNewRequest, tr };
  for (const step of def.steps) {
    if (!stepApplies(step, compact, args)) continue;
    await STEP_HANDLERS[step.op](step, ctx);
  }
}
