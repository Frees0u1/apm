// The one queue order, shared by the engine (workflow/lib/protocol.mjs) and the board server: highest priority first
// (catalog order, no label last), then lowest issue number. Normative text: workflow/spec/states.md section 1.1.

import { canonicalState } from "./state-alias.mjs";

// The label names of an issue or PR. Null-safe: no item or no labels gives []; an entry is a string or `{ name }`, and an
// entry with no string name is dropped. An old state name is read as the new one (state-alias.mjs).
// The same list with the names as GitHub holds them: a writer that removes a label needs the old state name too.
export const rawLabelNames = (item) => {
  const labels = item?.labels;
  if (!Array.isArray(labels)) return [];
  return labels.map((l) => (typeof l === "string" ? l : l?.was ?? l?.name)).filter((n) => typeof n === "string");
};

export const labelNames = (item) => {
  const labels = item?.labels;
  if (!Array.isArray(labels)) return [];
  return [...new Set(labels.map((l) => (typeof l === "string" ? l : l?.name)).filter((n) => typeof n === "string").map(canonicalState))];
};

// Labels are known by their group in .github/apm.yml (catalog: config.labels), never by name; only state names are fixed.
export const inGroup = (issue, catalog, group) => {
  const names = labelNames(issue);
  return catalog.filter((l) => l.group === group && names.includes(l.name)).map((l) => l.name);
};

// The position of the issue's label of a group in the catalog (priority listed highest first, size smallest first);
// no label of the group sorts last.
export const groupRank = (issue, catalog, group) => {
  const order = catalog.filter((l) => l.group === group).map((l) => l.name);
  const ranks = inGroup(issue, catalog, group).map((n) => order.indexOf(n));
  return ranks.length ? Math.min(...ranks) : Infinity;
};
export const priority = (issue, catalog) => groupRank(issue, catalog, "priority");

// A three-way compare: Infinity - Infinity is NaN.
export const compareQueue = (catalog) => (a, b) => {
  const pa = priority(a, catalog);
  const pb = priority(b, catalog);
  return pa === pb ? a.number - b.number : pa < pb ? -1 : 1;
};
