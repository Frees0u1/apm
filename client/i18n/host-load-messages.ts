// The English text of the host-load gauges in the booth of Agents › Full flow (docs/board.md "Agents tab").
// Kept apart from en.ts so it stays under the file-size limit; en.ts spreads it.
// A value is a string or a plural object ({ one, other, ... }); `{name}` marks a value from `t(key, values)`.
import type { Message } from "../../shared/i18n/catalogs/en.mjs";

export const hostLoadMessages = {
  "agents.booth.host.a11y": "Host load: {items}",
  "agents.booth.host.cpu": "CPU",
  "agents.booth.host.mem": "MEM",
  "agents.booth.host.disk": "DISK",
  "agents.booth.host.net": "NET",
  "agents.booth.host.io": "IO",
  "agents.booth.host.diskFree": "{size} free",
  "agents.booth.host.mb": "{n} MB",
  "agents.booth.host.gb": "{n} GB",
  "agents.booth.host.netValue": "↓{rx} ↑{tx} MB/s",
  "agents.booth.host.ioValue": "r{read} w{write} MB/s",
  "agents.booth.host.ioTotal": "{total} MB/s",
} satisfies Record<string, Message>;
