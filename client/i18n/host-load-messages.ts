// The English text of the host-load gauges in the booth of Agents › Full flow (docs/board.md "Agents tab"). The gauges
// show an icon and a number; these words are the screen reader labels and the units.
// Kept apart from en.ts so it stays under the file-size limit; en.ts spreads it.
// A value is a string or a plural object ({ one, other, ... }); `{name}` marks a value from `t(key, values)`.
import type { Message } from "../../shared/i18n/catalogs/en.mjs";

export const hostLoadMessages = {
  "agents.booth.host.a11y": "Host load: {items}",
  "agents.booth.host.cpu": "CPU {value}",
  "agents.booth.host.mem": "Memory {value}",
  "agents.booth.host.disk": "Disk free {value}",
  "agents.booth.host.mb": "{n} MB",
  "agents.booth.host.gb": "{n} GB",
} satisfies Record<string, Message>;
