// apm-flow migrate, the state rename `PendingDesign` -> `DesignReview`. The kit reads the old name as the new one with a
// warning (shared/state-alias.mjs), so this step is never urgent; it makes the repository say the new name. A dry run
// unless applied, idempotent, and it needs no pause or lease: the alias keeps a running engine correct in between.
//   1. GitHub: the label `PendingDesign` is renamed in place (the same rename as `labels sync` with an alias), so open and
//      closed issues and PRs carry `DesignReview`. When both labels exist nothing is renamed: each open item that
//      carries the old label moves to `DesignReview`, and the old label stays for closed items.
//   2. Config: the state label entry and board.unblockTo in every local profile (a backup is kept),
//      `.github/apm/config.yml`, `.github/apm.example.yml` and a legacy `.github/apm.yml` of this checkout. The entry gets `aliases: [PendingDesign]`.
//      Only the changed text is written: every other byte of the file stays (renameInText).
// This file and shared/state-alias.mjs are the only code that knows the old name.
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import YAML from "yaml";
import { canonicalState, isLegacyState, LEGACY_STATES } from "../../../shared/state-alias.mjs";
import { REPO_CONFIG_PATH } from "../../../shared/repo-config.mjs";
import { sameName } from "../../../shared/helpers.mjs";
import { staleBranches } from "./stale-branches.mjs";
import { atomicWrite } from "../atomic-write.mjs";

const OLD = "PendingDesign";
const NEW = LEGACY_STATES[OLD];

// Rewrites a parsed config document in place; returns how many entries changed.
export function renameInDoc(doc) {
  let count = 0;
  const labels = doc.get("labels", true);
  if (YAML.isSeq(labels)) {
    const names = new Set(labels.items.filter((m) => YAML.isMap(m) && m.get("group") === "state").map((m) => m.get("name")));
    for (const item of [...labels.items]) {
      if (!YAML.isMap(item) || item.get("group") !== "state" || !isLegacyState(item.get("name"))) continue;
      count += 1;
      if (names.has(NEW)) {
        labels.items.splice(labels.items.indexOf(item), 1);
        continue;
      }
      const old = item.get("name");
      item.set("name", canonicalState(old));
      const aliases = item.get("aliases", true);
      if (YAML.isSeq(aliases)) {
        if (!aliases.items.some((a) => (YAML.isScalar(a) ? a.value : a) === old)) aliases.add(old);
      } else {
        const seq = doc.createNode([old]);
        seq.flow = true;
        item.set("aliases", seq);
      }
    }
  }
  const board = doc.get("board", true);
  if (YAML.isMap(board) && isLegacyState(board.get("unblockTo"))) {
    board.set("unblockTo", NEW);
    count += 1;
  }
  return count;
}

const QUOTES = { PLAIN: "", QUOTE_DOUBLE: '"', QUOTE_SINGLE: "'" };

// The new name written over a scalar, in the same quotes; null for a block scalar.
function renameScalar(node) {
  if (!YAML.isScalar(node) || !(node.type in QUOTES)) return null;
  const q = QUOTES[node.type];
  return { start: node.range[0], end: node.range[1], insert: `${q}${NEW}${q}` };
}

// The offset after the last value of a map, or null when it ends in a block collection or a block scalar.
function mapEnd(map) {
  const last = map.items.at(-1);
  const node = last?.value ?? last?.key;
  if (!node || (!map.flow && !(YAML.isScalar(node) && node.type in QUOTES) && !node.flow)) return null;
  return node.range[1];
}

// The offset of the line break at or after `at` (before a `\r`), or the end of the text.
function lineEnd(text, at) {
  const i = text.indexOf("\n", at);
  if (i < 0) return text.length;
  return text[i - 1] === "\r" ? i - 1 : i;
}

// A new `key: value` entry after the last entry of a flow or block map.
function addEntry(text, map, entry) {
  const end = mapEnd(map);
  if (end === null) return null;
  if (map.flow) return { start: end, end, insert: `, ${entry}` };
  const key = map.items.at(-1).key.range[0];
  const indent = key - (text.lastIndexOf("\n", key - 1) + 1);
  const at = lineEnd(text, end);
  return { start: at, end: at, insert: `${text.includes("\r\n") ? "\r\n" : "\n"}${" ".repeat(indent)}${entry}` };
}

// The lines of one block sequence entry, or null when they hold other text.
function removeEntry(text, map) {
  const end = map.flow ? map.range[1] : mapEnd(map);
  const start = text.lastIndexOf("\n", map.range[0] - 1) + 1;
  if (end === null || !/^[ \t]*-[ \t]*$/.test(text.slice(start, map.range[0]))) return null;
  const stop = lineEnd(text, end);
  if (!/^[ \t]*(#.*)?$/.test(text.slice(end, stop))) return null;
  const next = text.indexOf("\n", stop);
  return { start, end: next < 0 ? text.length : next + 1, insert: "" };
}

// The text edits that make the same change as renameInDoc, at the source positions of the original nodes; null for a
// form that they do not cover.
function textEdits(doc, text) {
  const edits = [];
  const labels = doc.get("labels", true);
  if (YAML.isSeq(labels)) {
    const names = new Set(labels.items.filter((m) => YAML.isMap(m) && m.get("group") === "state").map((m) => m.get("name")));
    for (const item of labels.items) {
      if (!YAML.isMap(item) || item.get("group") !== "state" || !isLegacyState(item.get("name"))) continue;
      if (names.has(NEW)) {
        edits.push(removeEntry(text, item));
        continue;
      }
      const old = item.get("name");
      edits.push(renameScalar(item.get("name", true)));
      const aliases = item.get("aliases", true);
      if (aliases === undefined) edits.push(addEntry(text, item, `aliases: [${old}]`));
      else if (!YAML.isSeq(aliases)) return null;
      else if (!aliases.items.some((a) => (YAML.isScalar(a) ? a.value : a) === old)) {
        const last = aliases.items.at(-1);
        if (!aliases.flow || !last) return null;
        edits.push({ start: last.range[1], end: last.range[1], insert: `, ${old}` });
      }
    }
  }
  const board = doc.get("board", true);
  if (YAML.isMap(board) && isLegacyState(board.get("unblockTo"))) edits.push(renameScalar(board.get("unblockTo", true)));
  return edits.includes(null) ? null : edits;
}

// The migrated text of a config file and the number of changed entries. Only the changed text is edited, so the
// comments, quotes, line breaks and spaces of the rest stay. When the edit does not give the same data as renameInDoc,
// or the file has a form that it does not cover, the text is the full document written again.
export function renameInText(text) {
  const doc = YAML.parseDocument(text);
  const expected = doc.clone();
  const count = renameInDoc(expected);
  if (!count) return { text, count };
  const edits = textEdits(doc, text);
  if (edits) {
    let next = text;
    for (const e of edits.sort((a, b) => b.start - a.start)) next = next.slice(0, e.start) + e.insert + next.slice(e.end);
    const parsed = YAML.parseDocument(next);
    if (!parsed.errors.length && isDeepStrictEqual(parsed.toJS(), expected.toJS())) return { text: next, count };
  }
  return { text: String(expected), count };
}

// The config files of this checkout and the local profiles that name the old state: [{ file, kind, count }].
function configTargets(store) {
  const out = [];
  const add = (file, kind) => {
    let original;
    try {
      original = fs.readFileSync(file, "utf8");
    } catch {
      return;
    }
    if (!original.includes(OLD)) return;
    const doc = YAML.parseDocument(original);
    if (doc.errors.length) return;
    const count = renameInDoc(doc);
    if (count) out.push({ file, kind, count });
  };
  for (const n of store.localProfiles()) add(store.profileFile(n), "profile");
  add(path.join(store.root, REPO_CONFIG_PATH), "repo");
  add(path.join(store.root, ".github", "apm.example.yml"), "example");
  add(path.join(store.root, ".github", "apm.yml"), "legacy");
  return out;
}

// What the migration would change for one repository. `gh` is null for a repository without a GitHub origin.
export function planDesignReview({ store, gh }) {
  const notes = [];
  const plan = { repo: store.slug, rename: false, items: [], config: [], notes, blockers: [] };
  if (gh) {
    const labels = gh.list("repos/{owner}/{repo}/labels?per_page=100");
    const old = labels.find((l) => isLegacyState(l.name));
    const fresh = labels.find((l) => sameName(l.name, NEW));
    if (fresh && fresh.name !== NEW) plan.blockers.push(`the label "${fresh.name}" exists: rename it to exactly "${NEW}" on GitHub (the engine compares label names exactly), then run again`);
    if (old && !fresh) plan.rename = old.name;
    else if (old) {
      plan.items = gh.list(`repos/{owner}/{repo}/issues?state=open&labels=${encodeURIComponent(old.name)}&per_page=100`).map((i) => ({ number: i.number, pr: Boolean(i.pull_request), label: old.name }));
      notes.push(`both the labels ${old.name} and ${NEW} exist: nothing is renamed, the open items move, and ${old.name} stays for closed items`);
    }
    const stale = staleBranches(gh, (text) => renameInText(text).count);
    if (stale.length) notes.push(`open PRs whose branch still has the old config (they keep working; merge the default branch into each after the config change lands): ${stale.join(", ")}`);
  } else notes.push("no GitHub origin: the label and the open items are not migrated");
  plan.config = configTargets(store);
  if (plan.config.some((c) => c.kind === "example" || c.kind === "repo")) notes.push("the repository config file is rewritten in this checkout only: merge that change into the default branch (the engine reads the config there)");
  return plan;
}

export const designReviewIsEmpty = (p) => !p.rename && !p.items.length && !p.config.length;

export function formatDesignReview(plan, { applied = false } = {}) {
  const lines = [];
  const p = (s) => lines.push(`${plan.repo}: ${applied ? "" : "would "}${s}`);
  if (plan.rename) p(`rename the label ${plan.rename} to ${NEW} on GitHub (open and closed items follow)`);
  for (const i of plan.items) p(`move ${i.pr ? "PR" : "issue"} #${i.number} from ${i.label} to ${NEW}`);
  for (const c of plan.config) p(`rewrite ${c.count} state name(s) in ${c.kind} ${c.kind === "profile" ? path.basename(c.file) : path.relative(path.dirname(path.dirname(c.file)), c.file)}${c.kind === "profile" ? " (a backup is kept)" : ""}`);
  if (designReviewIsEmpty(plan)) lines.push(`${plan.repo}: nothing to migrate for the ${OLD} rename`);
  for (const n of plan.notes) lines.push(`${plan.repo}: note: ${n}`);
  for (const b of plan.blockers) lines.push(`${plan.repo}: blocked: ${b}`);
  return lines.join("\n");
}

// Writes the plan; returns what it did. The GitHub steps come first, so a stop in between leaves a repository that the
// next run finishes.
export function applyDesignReview(plan, { store, gh, by, now = () => Date.now() }) {
  const done = { rename: false, items: 0, config: 0 };
  if (designReviewIsEmpty(plan)) return done;
  if (gh) {
    if (plan.rename) {
      gh.gh("api", "-X", "PATCH", `repos/{owner}/{repo}/labels/${encodeURIComponent(plan.rename)}`, "-f", `new_name=${NEW}`);
      done.rename = true;
    }
    for (const i of plan.items) {
      gh.setState(i.number, [NEW], NEW);
      done.items += 1;
    }
  }
  const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
  for (const c of plan.config) {
    const text = fs.readFileSync(c.file, "utf8");
    const next = renameInText(text);
    if (!next.count) continue;
    if (c.kind === "profile") atomicWrite(path.join(store.dir, "backup", `${path.basename(c.file, ".yml")}.yml.${stamp}`), text);
    atomicWrite(c.file, next.text);
    done.config += 1;
  }
  store.event?.("migrate.design-review", { by, repo: plan.repo, rename: done.rename, items: done.items, config: done.config });
  return done;
}
