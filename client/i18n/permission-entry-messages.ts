// The English text of a permission card in Needs you: its answers, and the entry editor of Always allow (edited before it saves).
// Kept apart from en.ts so it does not pass the file-size limit; en.ts spreads it.
import type { Message } from "../../shared/i18n/catalogs/en.mjs";

export const permissionEntryMessages = {
  "needsYou.permission.asks": "{who} asks to run",
  "needsYou.permission.rule": "rule {rule}",
  "needsYou.permission.deny": "Deny",
  "needsYou.permission.denyA11y": "Deny: {subject}",
  "needsYou.permission.denied": "Denied",
  "needsYou.permission.allowOnce": "Allow once",
  "needsYou.permission.allowOnceA11y": "Allow once: {subject}",
  "needsYou.permission.allowedOnce": "Allowed once",
  "needsYou.permission.alwaysAllow": "Always allow",
  "needsYou.permission.alwaysAllowDomain": "Always allow {domain}",
  "needsYou.permission.allowInAll": "Allow {what} in all profiles",
  "needsYou.permission.alwaysConfirmA11y": "Confirm: always allow {pattern} for the {role} in all profiles",
  "needsYou.permission.alwaysA11y": "Always allow: {pattern}",
  "needsYou.permission.allowedInAll": "Allowed for {role} in all profiles",
  "needsYou.permission.editEntry": "Edit",
  "needsYou.permission.editEntryA11y": "Edit entry: {pattern}",
  "needsYou.permission.entrySave": "Save",
  "needsYou.permission.entrySaved": "Saved: {pattern}",
  "needsYou.permission.entryCounting": "Counting…",
  "needsYou.permission.entryCount": "{count} in 7 days",
  "needsYou.permission.entryCountFailed": "Could not count: {error}",
  "needsYou.permission.entryNoCover": "Does not cover this request",
} satisfies Record<string, Message>;
