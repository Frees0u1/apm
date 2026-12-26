// apm-flow migrate, the language key: `intake.language` is `submit.language` now, with no alias. The step moves a
// non-empty value when `submit.language` is not set, and drops the old key when the value is empty or
// `submit.language` is set. It covers `.github/apm.example.yml` only: the key is a repository fact, and an old value is
// an error in a profile or a template. Comments stay (YAML.parseDocument), and a second run changes nothing. A file the
// step cannot edit safely is listed as an error ("edit it by hand") and never stops the other steps.
import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { spliceKey } from "./yaml-splice.mjs";
import { staleBranches } from "./stale-branches.mjs";
import { atomicWrite } from "../atomic-write.mjs";

const EXAMPLE = path.join(".github", "apm.example.yml");
const keyOf = (p) => p.key?.value ?? p.key;

// Edits a parsed document in place. Returns "move", "drop" or null (nothing to do). The comment above the old key
// moves with it. Throws when `intake` or `submit` is not a mapping.
export function moveLanguageKey(doc) {
  const intake = doc.get("intake", true);
  if (!YAML.isMap(intake)) return null;
  const pair = intake.items.find((p) => keyOf(p) === "language");
  if (!pair) return null;
  const value = YAML.isScalar(pair.value) ? pair.value.value : pair.value;
  const comment = pair.key?.commentBefore;
  intake.items.splice(intake.items.indexOf(pair), 1);
  let submit = doc.get("submit", true);
  if (submit !== undefined && !(YAML.isScalar(submit) && submit.value === null) && !YAML.isMap(submit)) throw new Error("submit is not a mapping");
  const set = YAML.isMap(submit) && submit.has("language");
  const empty = value === undefined || value === null || value === "";
  if (set || empty) return "drop";
  if (!YAML.isMap(submit)) {
    submit = doc.createNode({});
    // An empty `submit:` key (a null value) takes the new mapping in place: a second `submit` key would break the file.
    if (doc.has("submit")) doc.set("submit", submit);
    else {
      const at = doc.contents.items.findIndex((p) => keyOf(p) === "intake");
      doc.contents.items.splice(at + 1, 0, doc.createPair("submit", submit));
    }
  }
  submit.set("language", pair.value);
  const target = submit.items.find((p) => keyOf(p) === "language");
  if (comment && target) {
    if (!YAML.isScalar(target.key)) target.key = new YAML.Scalar(target.key);
    target.key.commentBefore = comment;
  }
  return "move";
}

// What still names the old key: { repo, files: [{ file, kind, action }], errors, branches }.
// `gh` (optional) lists the open PR branches whose example file still has it.
export function planLanguage(store, { gh = null } = {}) {
  const files = [];
  const errors = [];
  const file = path.join(store.root, EXAMPLE);
  let doc = null;
  try {
    doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
  } catch {
    doc = null;
  }
  if (doc && !doc.errors.length) {
    try {
      const action = moveLanguageKey(doc);
      if (action) files.push({ file, kind: "example", action });
    } catch (e) {
      errors.push(`example apm.example.yml: ${e.message}; edit it by hand (move intake.language to submit.language)`);
    }
  }
  return { repo: store.slug, files, errors, branches: files.length ? staleBranches(gh, (text) => YAML.parse(text)?.intake?.language !== undefined) : [] };
}

export const languageIsEmpty = (p) => !p.files.length && !p.errors.length;

export function formatLanguage(plan, { applied = false } = {}) {
  const v = applied ? "" : "would ";
  const lines = [];
  for (const c of plan.files) lines.push(`${plan.repo}: ${v}${c.action === "move" ? "move intake.language to submit.language" : "drop intake.language (empty, or submit.language is set)"} in .github/apm.example.yml`);
  if (languageIsEmpty(plan)) lines.push(`${plan.repo}: nothing to migrate for the language key`);
  for (const e of plan.errors) lines.push(`${plan.repo}: blocked: ${e}`);
  if (plan.files.length) lines.push(`${plan.repo}: note: the example file is rewritten in this checkout only: merge that change into the default branch by PR (the engine reads the repository config there)`);
  if (plan.branches.length) lines.push(`${plan.repo}: note: open PRs whose branch still has the old .github/apm.example.yml (merge the default branch into each after the config change lands): ${plan.branches.join(", ")}`);
  return lines.join("\n");
}

// Writes the plan, listed again from the file. Returns { files } count.
export function applyLanguage(store) {
  const done = { files: 0 };
  for (const c of planLanguage(store).files) {
    const text = fs.readFileSync(c.file, "utf8");
    let next;
    try {
      next = spliceKey(text, moveLanguageKey, { source: "intake", oldKey: "language", section: "submit", newKey: "language" });
    } catch {
      throw new Error(`${c.file}: could not change intake.language without breaking the file; edit it by hand`);
    }
    if (next === null) continue;
    atomicWrite(c.file, next);
    done.files += 1;
  }
  return done;
}
