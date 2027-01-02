// `apm-flow config --keys`: one row for each key of the effective config, with the level, the layer, the file, the key
// path in that file and the way to change it (workflow/spec/config.md, "The key list"). A read only: it resolves the
// config and reads settings.yml as raw text. It never loads experiment code and never calls the Eva gate.
// Privacy: a row names a file by a label, never by a path. Every text that leaves (a value, a warning, an error) goes
// through cleanText(): it removes the config home, the state directory, the checkout, the home folder, the host name,
// the host, user and query of a URL, any other absolute path and every rejected secret value. A failure to resolve the
// config gives a fixed message, never the text of the exception.
import os from "node:os";
import path from "node:path";
import { SCHEMA, HOME_FILES, homeOf, isBelow, joinKey, nodeAt, splitKey } from "../../../shared/config-schema.mjs";
import { ENV_NAME_PATTERN } from "../../../shared/mcp-config.mjs";
import { ignore } from "../../../shared/ignore.mjs";
import { configHome } from "../../../server/apm-paths.mjs";
import { machineProfilesDir, settingsPath, stateDirOf } from "./paths.mjs";
import { getIn, repoLayer, resolveConfig, resolveMaintainers } from "./resolve.mjs";
import { parseSettings } from "./settings.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// Where a layer comes from: the level of the row.
const LEVEL = { kit: "kit", repo: "repo" };
// The change path of a home: the repository file changes by PR, settings.yml and a profile by the board.
const CHANGE = { repo: "pr", settings: "board", profile: "board" };

// The leaves of `repos.<owner/repo>.experiments.eva`. They are the fields of the grant (workflow/lib/eva-gate.mjs). The
// names are written here, so this read never imports the gate and its storage helpers.
const EVA_LEAVES = ["enabled", "replay", "issueIntake", "strategyTrials", "rollout"];
const EVA_INVALID = "not valid: the node must be a mapping of the keys above with true or false";
const NAME_INVALID = "not valid: the value is not an environment variable name";
const LEGACY_LAYOUT = "the repository still uses the old profile layout (an active file). Run apm-flow migrate.";
const UNRESOLVED = "the config cannot be resolved. Run apm-flow config check for the reason.";
const MAINTAINERS_NOTE = '"@owner" in the file';
const ENV_NAME = new RegExp(ENV_NAME_PATTERN);
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const URL_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;
// An absolute path of two or more parts (`/approve` is a word, not a path), a home path or a Windows path.
const PATH_TEXT = /(^|[\s=:"'(,])(~\/[^\s"']*|\/[^\s/"']+(?:\/[^\s"']*)+|[A-Za-z]:\\[^\s"']*)/g;

// The names of environment variables that a config leaf holds, or null for any other leaf. A config value never holds a
// secret itself: it holds the name of the variable (mcp.servers.<name>.env[] and .headers.<Header>). This is the one
// place that knows which leaves do. Each name gets a row with secret: set | not set.
export function secretNames(key, value) {
  const parts = splitKey(key);
  if (parts[0] !== "mcp" || parts[1] !== "servers" || parts.length < 4) return null;
  if (parts[3] === "env" && parts.length === 4) return Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
  // The entries may not be valid names: the caller checks each one before it shows or looks it up.
  if (parts[3] === "headers" && parts.length === 5) return typeof value === "string" ? [value] : [];
  return null;
}

// "set" when the environment of this process holds a non-empty value for the name. The value is never read into a row.
export const secretState = (name, env = process.env) => (typeof env[name] === "string" && env[name] !== "" ? "set" : "not set");

// The change path of a key: a runtime override is changed by the board; a key with a home by its home; a key with no
// home (a kit default the schema does not place) cannot be changed.
export function changePathOf(key, layer) {
  if (layer === "runtime") return "board";
  return CHANGE[homeOf(key)] ?? "none";
}

// A layer record as a label that holds no path.
function fileLabel(store, src) {
  switch (src.layer) {
    case "kit": return "kit";
    case "settings": return "settings.yml";
    case "host": return "preferences.json";
    case "local-rules": return "permissions.yml";
    case "runtime": return "runtime.json";
    case "host-zone": return "host";
    case "profile": return src.profile?.startsWith("repo:") ? `templates/${src.profile.slice(5)}.yml` : `profiles/${src.profile}.yml`;
    default: {
      // The repository layer: a label `origin/<branch>@<sha12>:<path>`, or an absolute path in the checkout.
      const f = src.file;
      if (!f) return HOME_FILES.repo.file;
      if (!path.isAbsolute(f)) return f;
      const rel = path.relative(store.root, f);
      return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : path.basename(f);
    }
  }
}

const layerName = (src) => (src.layer === "settings" && src.repo ? `settings:${src.repo}` : src.layer);

// The path of the key inside its file.
function keyPathOf(key, src) {
  if (src.layer === "runtime") return src.id;
  if (src.layer === "settings" && src.repo) return joinKey(["repos", src.repo, ...splitKey(key)]);
  return key;
}

// The text without anything private. `rejected` lists values that the schema refused (a literal in a place for a
// variable name): a validation message quotes them, so they go first.
function cleanText(text, store, rejected = []) {
  const pairs = [
    [settingsPath(store.env), "settings.yml"],
    [machineProfilesDir(store.env), "profiles"],
    [stateDirOf(store.slug, store.env), "<state directory>"],
    [configHome(store.env), "<config home>"],
    [store.root, "<checkout>"],
    [os.homedir(), "<home>"],
  ].filter(([from]) => typeof from === "string" && from.length > 1);
  let out = String(text);
  for (const value of rejected) out = out.split(value).join("<value>");
  for (const [from, to] of pairs.sort((a, b) => b[0].length - a[0].length)) out = out.split(from).join(to);
  const host = os.hostname();
  if (host && host.length > 3) out = out.split(host).join("<host>");
  return out
    .replace(URL_TEXT, (url) => `${url.match(URL_SCHEME)[0]}<host>`)
    .replace(PATH_TEXT, (_, lead) => `${lead}<path>`);
}

// A config value without anything private: strings are cleaned, lists and mappings item by item.
function cleanValue(value, store, rejected) {
  if (typeof value === "string") return cleanText(value, store, rejected);
  if (Array.isArray(value)) return value.map((v) => cleanValue(v, store, rejected));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanValue(v, store, rejected)]));
  return value;
}

function baseRow(key, value, src, store) {
  const layer = layerName(src);
  return {
    key, value, level: LEVEL[src.layer] ?? "machine", layer, file: fileLabel(store, src), keyPath: keyPathOf(key, src),
    home: homeOf(key) ?? null, change: changePathOf(key, src.layer),
  };
}

// The rows of one leaf: one row, or one row for each variable name of a secret leaf.
// A name that is no environment variable name is a literal that someone put in the wrong place: it is never shown and
// never looked up. Its row has no value, and the value goes to `rejected` so that no message quotes it.
function rowsOf(key, value, src, store, ctx) {
  const names = secretNames(key, value);
  if (!names) return [baseRow(key, cleanValue(value, store, ctx.rejected), src, store)];
  const list = Array.isArray(value);
  return names.map((name, i) => {
    const row = (v) => baseRow(list ? `${key}[${i}]` : key, v, src, store);
    if (ENV_NAME.test(name)) return { ...row(name), secret: secretState(name, ctx.env) };
    ctx.rejected.push(name);
    return { ...row(null), note: NAME_INVALID };
  });
}

// The hand-edit rows: keys that no apm-flow command writes. Read from the raw settings.yml, so no gate runs.
function handRows(store) {
  const slug = store.slug;
  const { raw } = parseSettings(store.env);
  const entry = isObj(raw?.repos) ? raw.repos[slug] : undefined;
  const node = isObj(entry) && isObj(entry.experiments) ? entry.experiments.eva : undefined;
  const base = `repos.${slug}.experiments.eva`;
  const row = (key, value, note) => ({
    key, value, level: "machine", layer: `settings:${slug}`, file: "settings.yml", keyPath: key, home: "settings", change: "hand", ...(note ? { note } : {}),
  });
  if (node === undefined) return EVA_LEAVES.map((leaf) => row(`${base}.${leaf}`, null, "not set"));
  const invalid = !isObj(node) || Object.keys(node).some((k) => !EVA_LEAVES.includes(k)) || Object.values(node).some((v) => typeof v !== "boolean");
  if (invalid) return [row(base, null, EVA_INVALID)];
  return EVA_LEAVES.map((leaf) => (leaf in node ? row(`${base}.${leaf}`, node[leaf]) : row(`${base}.${leaf}`, null, "not set")));
}

function* repoLeaves(node = SCHEMA, parts = []) {
  if (node.t !== "object" || node.open) {
    const key = joinKey(parts);
    if (homeOf(key) === "repo") yield key;
    return;
  }
  for (const [name, child] of Object.entries(node.fields)) {
    if (!node.removed?.includes(name)) yield* repoLeaves(child, [...parts, name]);
  }
}

// The gates use the recorded commit even in a linked worktree.
function addRepoRows(rows, store, repoFile, rejected) {
  const byKey = new Map(rows.map((row) => [row.key, row]));
  for (const key of repoLeaves()) {
    if (byKey.has(key) || rows.some((row) => isBelow(row.key, key))) continue;
    const row = { ...baseRow(key, null, { layer: "repo", file: repoFile }, store), note: cleanText("not set", store, rejected) };
    rows.push(row);
    byKey.set(key, row);
  }
  const base = repoLayer(store.root, stateDirOf(store.slug, store.env), { fromBase: true });
  for (const key of ["verification", "coreContracts.paths", "coreContracts.tests"]) {
    const row = byKey.get(key);
    if (!base.base) {
      row.note = cleanText("This value is not from the default branch. The gates use no value.", store, rejected);
      continue;
    }
    const value = getIn(base.raw, key);
    const source = value === undefined ? { layer: "kit" } : { layer: "repo", file: base.file };
    Object.assign(row, baseRow(key, cleanValue(value ?? nodeAt(key).default, store, rejected), source, store));
    row.file = cleanText(row.file, store, rejected);
    if (key === "verification" && base.warnings?.length) {
      row.note = cleanText("The capture gate ignores the base file while warnings remain.", store, rejected);
    }
  }
}

// The key list of one repository. It is a read only.
export function configKeys(store, { primary, env = process.env } = {}) {
  let r;
  try {
    r = resolveConfig(store, { primary });
  } catch (e) {
    // The message of the exception can name a file of this machine: the result holds a fixed text instead.
    ignore("a config that cannot be resolved gives a fixed message, not the text of the exception", e);
    const result = { profile: null, revision: "", rows: [], warnings: [], errors: [isLegacyLayout(store) ? LEGACY_LAYOUT : UNRESOLVED] };
    // The old location needs migration. Show its label without using its values.
    try {
      const source = repoLayer(store.root, stateDirOf(store.slug, store.env), { migration: true });
      if (source.legacy) result.repoFile = cleanText(fileLabel(store, source), store);
    } catch (error) {
      ignore("the file label is optional when the config cannot be read", error);
    }
    return result;
  }
  const ctx = { env, rejected: [] };
  const rows = [];
  for (const [key, chain] of r.sources) {
    const win = chain.at(-1);
    if (win.replaced) continue;
    const value = getIn(r.config, key);
    const made = rowsOf(key, key === "maintainers" && Array.isArray(value) ? resolveMaintainers(value, store.slug) : value, win, store, ctx);
    // The row shows the logins; the note tells a reader that the file keeps the placeholder.
    if (key === "maintainers" && Array.isArray(value) && value.includes("@owner")) for (const row of made) row.note = MAINTAINERS_NOTE;
    rows.push(...made);
  }
  rows.push(...handRows(store));
  const clean = (text) => cleanText(text, store, ctx.rejected);
  const repoFile = clean(fileLabel(store, r.layers.find((src) => src.layer === "repo") ?? { layer: "repo" }));
  try {
    addRepoRows(rows, store, repoFile, ctx.rejected);
  } catch (error) {
    ignore("the recorded config cannot be read", error);
    return { profile: null, revision: "", rows: [], warnings: [], errors: [UNRESOLVED] };
  }
  rows.sort((a, b) => Number(a.key > b.key) - Number(a.key < b.key));
  return { repoFile, profile: r.profile?.name ?? null, selection: store.selection(), revision: r.revision, rows, warnings: r.warnings.map(clean), errors: r.errors.map(clean) };
}

function isLegacyLayout(store) {
  try {
    return store.layout() === "legacy";
  } catch (e) {
    ignore("the layout cannot be read: the result says only that the config cannot be resolved", e);
    return false;
  }
}

const show = (v) => (v === undefined || v === null ? "(not set)" : JSON.stringify(v));

// One line for each row: key, value, level/layer, file, change path.
export function formatKeys(result) {
  const lines = result.rows.map((x) => `${x.key}  ${show(x.value).slice(0, 80)}${x.secret ? ` (${x.secret})` : ""}${x.note && x.note !== "not set" ? ` (${x.note})` : ""}  ${x.level}/${x.layer}  ${x.file}  ${x.change}`);
  for (const w of result.warnings) lines.push(`warning: ${w}`);
  for (const e of result.errors) lines.push(`error: ${e}`);
  return lines.join("\n");
}
