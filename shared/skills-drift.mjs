// One `skillsDrift` entry of engine.json as text. Current files hold the objects that `skillsDrift()` in
// workflow/lib/doctor.mjs returns; older files hold strings.
export function skillsDriftText(entry) {
  if (!entry) return "";
  if (typeof entry === "string") return entry;
  return entry.detail || `${entry.provider} (${entry.installed} != ${entry.cli})`;
}

// All entries of a `skillsDrift` list as texts; falsy entries are dropped.
export function skillsDriftTexts(list) {
  return Array.isArray(list) ? list.filter(Boolean).map(skillsDriftText) : [];
}
