// The English text of the optional note on a worker choice of a decision card.
// Kept apart from en.ts so it does not pass the file-size limit; en.ts spreads it.
import type { Message } from "../../shared/i18n/catalogs/en.mjs";

export const decisionNoteMessages = {
  "needsYou.decision.optionalNote": "{label}: note (optional)",
  "needsYou.decision.addNote": "Add note",
  "needsYou.decision.addNoteA11y": "Add a note to the answer for {id}",
  "needsYou.decision.noteForCard": "Note for {id}",
  "needsYou.decision.notePlaceholder": "Note (optional); a letter sends it",
  "needsYou.decision.replyOther": "Reply other",
  // The pattern field of a rule-gap card.
  "needsYou.decision.pattern": "Pattern to allow",
  "needsYou.decision.patternFor": "Pattern to allow for {id}",
  "needsYou.decision.patternCount": "Seen {count} times",
} satisfies Record<string, Message>;
