// The English text of the Approved stamp (docs/design.md 2.3.2a): the stamp word, its "by" line and the row label.
// Kept apart from en.ts so it stays under the file-size limit; en.ts spreads it.
// `{name}` marks a value from `t(key, values)`. The keys sit under `review.` (the For you review part of the zh-CN catalog).
import type { Message } from "../../shared/i18n/catalogs/en.mjs";

export const stampMessages = {
  "review.stamp.word": "Approved",
  "review.stamp.by": "by {login}",
  "review.stamp.bySupervisor": "by supervisor",
  "review.stamp.a11y": "Approved by {login}",
  "review.stamp.a11ySupervisor": "Approved by supervisor",
} satisfies Record<string, Message>;
