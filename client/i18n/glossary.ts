// Terms that stay in English in every language.
export const KEPT_TERMS = ["AI", "Agent", "For you", "PR", "Rebase"];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The glossary terms that occur in `text` as whole words, in glossary order.
// A word boundary is a Latin letter, a digit or `_`. A CJK character next to a term does not hide it.
export function keptTermsIn(text: string): string[] {
  return KEPT_TERMS.filter((term) => new RegExp(`(?<![A-Za-z0-9_])${escape(term)}(?![A-Za-z0-9_])`).test(text));
}
