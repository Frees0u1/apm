// The config check of the hot update for every registered repository. The engine ticks all of them with the new CLI,
// so a key that the new code refuses in one repository must stop the update before anything changes.
// All effects come in as arguments: `inspect(path)` returns { ok, slug, path } or { ok: false, reason };
// `refresh(path, slug)` (optional) returns { branch, sha }, { error }, or null/undefined when skipped;
// `check(path)` returns { ok, errors: [string] }.

import { firstLine } from "../../shared/helpers.mjs";

const isGithub = (entry) => !String(entry.slug).startsWith("local/");

export function checkRegisteredConfigs({ entries, inspect, check, refresh }) {
  const checked = [];
  const skipped = [];
  const failed = [];
  const warnings = [];
  for (const entry of entries.filter(isGithub)) {
    const found = inspect(entry.path);
    if (!found.ok) {
      skipped.push({ slug: entry.slug, path: entry.path, reason: found.reason });
      continue;
    }
    if (typeof refresh === "function") {
      let refreshed;
      try {
        refreshed = refresh(found.path, entry.slug);
      } catch (e) {
        refreshed = { error: firstLine(e) };
      }
      if (refreshed?.error) {
        warnings.push({ slug: entry.slug, path: found.path, error: String(refreshed.error) });
      }
    }
    const result = check(found.path);
    checked.push({ slug: entry.slug, path: found.path });
    if (!result.ok) failed.push({ slug: entry.slug, path: found.path, errors: result.errors });
  }
  return { checked, skipped, failed, warnings };
}

export function formatRegisteredConfigs({ checked, skipped, failed, warnings = [] }) {
  const lines = [];
  for (const s of skipped) lines.push(`note: skipped ${s.slug} (${s.path}): ${s.reason}`);
  for (const w of warnings) {
    lines.push(`warning: ${w.slug} (${w.path}): the default branch could not be recorded (${w.error}); the check uses the previous record`);
  }
  if (!failed.length) {
    lines.push(`config check passed in ${checked.length} registered repositor${checked.length === 1 ? "y" : "ies"}`);
    return lines.join("\n");
  }
  for (const f of failed) {
    lines.push(`${f.slug} (${f.path}):`);
    for (const e of f.errors) lines.push(`  error: ${e}`);
    lines.push("  fix: run `apm-flow migrate` in this checkout and merge the config change to the default branch");
  }
  return lines.join("\n");
}

// Runs `config check --json` with the staged CLI in one checkout. `exec(args, cwd)` returns stdout and throws an error
// with `stdout` when the command exits 1. A timeout or a non-JSON answer counts as a failed check.
export function runConfigCheck(exec, cwd) {
  let out;
  try {
    out = exec(["config", "check", "--json"], cwd);
  } catch (e) {
    if (typeof e.stdout !== "string" || !e.stdout.trim()) return { ok: false, errors: [firstLine(e)] };
    out = e.stdout;
  }
  try {
    const json = JSON.parse(out);
    const errors = Array.isArray(json.errors) ? json.errors.map(String) : [];
    if (json.ok === true && !errors.length) return { ok: true, errors };
    return { ok: false, errors: errors.length ? errors : ["config check reported a failure"] };
  } catch {
    return { ok: false, errors: [firstLine(out) || "config check gave no JSON"] };
  }
}
