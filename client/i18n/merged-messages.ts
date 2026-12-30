// The English text of For you › Recently merged (docs/design.md 2.3). Kept apart from en.ts so it stays under the file-size limit; en.ts spreads it.
// A value is a string or a plural object ({ one, other, ... }); `{name}` marks a value from `t(key, values)`.
import type { Message } from "../../shared/i18n/catalogs/en.mjs";

export const mergedMessages = {
  "merged.title": "Recently merged",
  "merged.collapse": "Collapse Recently merged",
  "merged.expand": "Expand Recently merged",
  "merged.newer": "Newer merges",
  "merged.older": "Older merges",
  "merged.loadFailed": "Couldn't load older merges: {error}",
  "merged.row.label": "Open merged PR #{pr}{title} on GitHub, merged {age} ago",
  "merged.row.commits": "commits {n}",
  "merged.row.additions": "additions {n}",
  "merged.row.deletions": "deletions {n}",
  "merged.row.priority": "priority {text}",
  "merged.row.epic": "epic item",
  "merged.row.rework": "rework {n}",
  "merged.row.epicTag": "Epic",
} satisfies Record<string, Message>;
