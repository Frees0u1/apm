// The checks of a translated catalog (or a part of one) against English. Not a test file: the tests import it.
import type { Message } from "../client/i18n/catalogs/en.ts";
import { keptTermsIn } from "../client/i18n/glossary.ts";

type Messages = Record<string, Message>;

const forms = (m: Message): Record<string, string> => (typeof m === "string" ? { other: m } : m);
const placeholdersIn = (text: string): string[] => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort();

// One line for each kept term or `{name}` that a translated form drops or adds, against the English form of the same name
// (the English `other` form when English has no such form). A key that English lacks is skipped: it is not a form problem.
export function formProblems(tag: string, have: object, english: object): string[] {
  const translated = have as Messages;
  const source = english as Messages;
  const problems: string[] = [];
  for (const key of Object.keys(translated)) {
    if (!(key in source)) continue;
    const sourceForms = forms(source[key]);
    for (const [form, text] of Object.entries(forms(translated[key]))) {
      const original = sourceForms[form] ?? sourceForms.other;
      for (const term of keptTermsIn(original)) {
        if (!keptTermsIn(text).includes(term)) problems.push(`${tag}: key ${key} lacks kept term ${term}`);
      }
      const want = placeholdersIn(original);
      const got = placeholdersIn(text);
      for (const name of want) if (!got.includes(name)) problems.push(`${tag}: key ${key} lacks placeholder {${name}}`);
      for (const name of got) if (!want.includes(name)) problems.push(`${tag}: key ${key} adds placeholder {${name}}`);
    }
  }
  return problems;
}

// One line for each problem of a catalog against English: a missing key, an extra key, a dropped kept term, or a dropped or added placeholder.
export function catalogProblems(catalog: { meta: { tag: string }; messages: object }, english: { messages: object }): string[] {
  const tag = catalog.meta.tag;
  const have = catalog.messages as Messages;
  const source = english.messages as Messages;
  const problems: string[] = [];
  for (const key of Object.keys(source)) if (!(key in have)) problems.push(`${tag}: missing key ${key}`);
  for (const key of Object.keys(have)) if (!(key in source)) problems.push(`${tag}: extra key ${key}`);
  return [...problems, ...formProblems(tag, have, source)];
}
