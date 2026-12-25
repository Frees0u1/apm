// Terms that stay in English in every language.
export const KEPT_TERMS = ["AI", "Agent", "PR", "Rebase"];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The glossary terms that occur in `text` as whole words, in glossary order.
export function keptTermsIn(text: string): string[] {
  return KEPT_TERMS.filter((term) => new RegExp(`(?<![\\p{L}\\p{N}_])${escape(term)}(?![\\p{L}\\p{N}_])`, "u").test(text));
}
