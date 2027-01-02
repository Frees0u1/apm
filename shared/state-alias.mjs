// The state `PendingDesign` is `DesignReview` now. The kit still reads the old name as the same state, with a warning
// that names the migration. This file and workflow/lib/config/migrate-design-review.mjs are the only code that knows
// the old name. Normative text: workflow/spec/labels.md (Renamed state labels).

export const LEGACY_STATES = { PendingDesign: "DesignReview" };

const LEGACY_LOWER = new Map(Object.entries(LEGACY_STATES).map(([old, now]) => [old.toLowerCase(), now]));

// The current name of a state: an old name gives its new name, any other value is returned as it is.
export function canonicalState(name) {
  return typeof name === "string" && LEGACY_LOWER.has(name.trim().toLowerCase()) ? LEGACY_LOWER.get(name.trim().toLowerCase()) : name;
}

export const isLegacyState = (name) => typeof name === "string" && LEGACY_LOWER.has(name.trim().toLowerCase());

// The old names of a current state: "DesignReview" gives ["PendingDesign"].
export const legacyNamesOf = (name) => Object.entries(LEGACY_STATES).filter(([, now]) => now === name).map(([old]) => old);

export const MIGRATE_HINT = "run apm-flow migrate (dry run first, then --apply) or apm-flow labels sync";

// A label list read from GitHub (strings or { name } entries), with an old state name read as the new one and no
// duplicate when an item carries both. The shape of each entry is kept; a renamed `{ name }` entry gets `was`, the name
// on GitHub, so a writer can still remove it (rawLabelNames in queue-order.mjs).
export function canonicalLabels(labels) {
  if (!Array.isArray(labels)) return labels;
  const seen = new Set();
  const out = [];
  for (const l of labels) {
    const name = typeof l === "string" ? l : l?.name;
    const now = canonicalState(name);
    if (typeof name !== "string") {
      out.push(l);
      continue;
    }
    if (seen.has(now)) continue;
    seen.add(now);
    if (now === name) out.push(l);
    else out.push(typeof l === "string" ? now : { ...l, name: now, was: name });
  }
  return out;
}

// A config that still names an old state in a state label or in board.unblockTo, read as the new name. Returns
// { labels, unblockTo, warnings }; the input is not changed. A label entry gets the old name as an alias, so
// labels sync renames it in place.
export function canonicalConfigStates({ labels, unblockTo } = {}) {
  const warnings = [];
  let outLabels = labels;
  if (Array.isArray(labels)) {
    const names = new Set(labels.filter((l) => l && typeof l === "object" && typeof l.name === "string").map((l) => l.name));
    outLabels = labels.map((l, i) => {
      if (!l || typeof l !== "object" || l.group !== "state" || !isLegacyState(l.name)) return l;
      const now = canonicalState(l.name);
      warnings.push(`labels[${i}]: the state ${l.name} was renamed to ${now}; ${MIGRATE_HINT}`);
      if (names.has(now)) return l;
      return { ...l, name: now, aliases: [...new Set([...(Array.isArray(l.aliases) ? l.aliases : []), l.name])] };
    });
    // An old entry next to the new one is dropped: the new entry stands for the state.
    outLabels = outLabels.filter((l) => !(l && typeof l === "object" && l.group === "state" && isLegacyState(l.name)));
  }
  let outUnblock = unblockTo;
  if (isLegacyState(unblockTo)) {
    warnings.push(`board.unblockTo: the state ${unblockTo} was renamed to ${canonicalState(unblockTo)}; ${MIGRATE_HINT}`);
    outUnblock = canonicalState(unblockTo);
  }
  return { labels: outLabels, unblockTo: outUnblock, warnings };
}
