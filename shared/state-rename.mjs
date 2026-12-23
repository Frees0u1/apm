// The one-time rename of the state `PendingPick` to `Ready`. This file and workflow/lib/config/migrate-ready.mjs
// are the only code that knows the old name: the config check below refuses it, and the migration rewrites it.
import { sameName } from "./helpers.mjs";

export const OLD_STATE = "PendingPick";
export const NEW_STATE = "Ready";

const isOld = (name) => typeof name === "string" && sameName(name.trim(), OLD_STATE);

// The messages for a config that still names the old state, in a state label or in board.unblockTo; [] when it does not.
export function staleStateErrors({ labels, unblockTo } = {}) {
  const where = [];
  if (Array.isArray(labels)) labels.forEach((l, i) => { if (l && typeof l === "object" && isOld(l.name) && l.group === "state") where.push(`labels[${i}]`); });
  if (isOld(unblockTo)) where.push("board.unblockTo");
  return where.map((at) => `${at}: the state ${OLD_STATE} was renamed to ${NEW_STATE}; run apm-flow migrate (dry run first, then --apply) and merge the default branch into any branch that still has the old config`);
}

// Rewrites the old name in text (a profile, a config file) and counts the replacements.
export function renameInText(text) {
  let n = 0;
  const out = text.replace(new RegExp(`\\b${OLD_STATE}\\b`, "g"), () => { n += 1; return NEW_STATE; });
  return { text: out, count: n };
}

// Rewrites the old name in every string of a JSON value; returns { value, count }.
export function renameInValue(value) {
  let count = 0;
  const walk = (v) => {
    if (typeof v === "string") {
      const r = renameInText(v);
      count += r.count;
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return { value: walk(value), count };
}
