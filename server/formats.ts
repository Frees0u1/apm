import YAML from "yaml";
import type { Format, FormatSection } from "../shared/contracts.ts";
import { ignore } from "../shared/ignore.mjs";
import { gh } from "./gh.ts";

// The kit's issue forms (workflow/templates/github/ISSUE_TEMPLATE), bundled with the board for repositories without
// forms of their own. test/request.test.ts keeps these copies equal to the files.
export const KIT_FORMS: Record<string, string> = {
  "bug.yml": `name: Bug
description: Something does not work as it should
type: Bug
labels: [Triage]
body:
  - type: textarea
    id: what
    attributes:
      label: What happened
      description: What you did, what you saw, what you expected.
    validations:
      required: true
  - type: textarea
    id: evidence
    attributes:
      label: Evidence
      description: Logs, screenshots, versions, steps to reproduce.
`,
  "feature.yml": `name: Feature
description: A new capability or an improvement
type: Feature
labels: [Triage]
body:
  - type: textarea
    id: want
    attributes:
      label: What you want
      description: Who needs it and what changes for them.
    validations:
      required: true
  - type: textarea
    id: done
    attributes:
      label: Done when
      description: How we can tell it works.
`,
  "task.yml": `name: Task
description: Research, refactoring, docs, tooling or a tracking issue
type: Task
labels: [Triage]
body:
  - type: textarea
    id: task
    attributes:
      label: Task
      description: What to do and why. For a tracking issue, list children as "- [ ] #123".
    validations:
      required: true
`,
};

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const FIELD_TYPES = ["textarea", "input", "dropdown", "checkboxes"];
export const isFormFile = (name: string) => /\.ya?ml$/i.test(name) && !/^config\.ya?ml$/i.test(name);

// One issue form as a format: its fields become `### <label>` sections, as GitHub renders a submitted form, with
// their description and `required`; markdown elements are guidance only. null when it is not a usable form.
export function parseForm(text: string, file: string): Format | null {
  let doc: Raw | null;
  try {
    doc = obj(YAML.parse(text));
  } catch (e) {
    ignore("text that is not YAML is not a format", e);
    return null;
  }
  if (!doc || !Array.isArray(doc.body)) return null;
  const name = str(doc.type) || str(doc.name);
  if (!name) return null;
  const sections: FormatSection[] = [];
  const guidance: string[] = [];
  for (const el of doc.body.map(obj)) {
    const attrs = obj(el?.attributes) ?? {};
    if (el?.type === "markdown") {
      if (str(attrs.value)) guidance.push(str(attrs.value).replace(/\s+/g, " "));
    } else if (FIELD_TYPES.includes(el?.type as string) && str(attrs.label)) {
      const options = Array.isArray(attrs.options) ? attrs.options.map((o) => str(obj(o)?.label ?? o)).filter(Boolean) : [];
      sections.push({ label: str(attrs.label), description: str(attrs.description), required: obj(el?.validations)?.required === true, options });
    }
  }
  return { name, type: str(doc.type) || null, about: str(doc.description), file, sections, guidance };
}

export const kitFormats = (): Format[] => Object.entries(KIT_FORMS).map(([f, t]) => parseForm(t, f)).filter((f): f is Format => !!f);

export type RepoFormats = { formats: Format[]; source: "repository" | "kit"; error: string | null };
type Fetch = (args: string[]) => Promise<string>;

// The repository's forms on its default branch; without any usable form, the kit's.
export async function fetchFormats(repo: string, run: Fetch = (a) => gh(a)): Promise<RepoFormats> {
  let list: { name: string; type: string }[];
  try {
    list = JSON.parse(await run(["api", `repos/${repo}/contents/.github/ISSUE_TEMPLATE`]));
  } catch (e) {
    if (/Not Found|HTTP 404/.test((e as Error).message)) return { formats: kitFormats(), source: "kit", error: null };
    throw e;
  }
  const files = (Array.isArray(list) ? list : []).filter((f) => f.type === "file" && isFormFile(f.name)).sort((a, b) => a.name.localeCompare(b.name));
  const bad: string[] = [];
  const formats: Format[] = [];
  for (const f of files) {
    const text = await run(["api", `repos/${repo}/contents/.github/ISSUE_TEMPLATE/${f.name}`, "-H", "Accept: application/vnd.github.raw+json"]);
    const form = parseForm(text, f.name);
    if (form && !formats.some((x) => x.name.toLowerCase() === form.name.toLowerCase())) formats.push(form);
    else if (!form) bad.push(f.name);
  }
  const error = bad.length ? `Not usable as issue forms: ${bad.join(", ")}` : null;
  return formats.length ? { formats, source: "repository", error } : { formats: kitFormats(), source: "kit", error };
}

const TTL_MS = 60_000;
const cache = new Map<string, { at: number; value: Promise<RepoFormats> }>();
export const clearFormatCache = () => cache.clear();
// Cached with the rest of the workflow: one minute.
export function repoFormats(repo: string): Promise<RepoFormats> {
  const hit = cache.get(repo);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = fetchFormats(repo);
  cache.set(repo, { at: Date.now(), value });
  // A failed fetch evicts only itself, not a newer entry made after a cache clear.
  value.catch(() => { if (cache.get(repo)?.value === value) cache.delete(repo); });
  return value;
}
