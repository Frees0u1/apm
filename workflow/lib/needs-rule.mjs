// The capability an unclassified unit would need, as the rule of its pending request: `needs:command/<program>`,
// `needs:fetch`, `needs:mcp/<server>/<tool>`, `needs:read-outside`, `needs:write-outside` or `needs:tool/<name>`.
// Only a short plain name enters the rule: no argument, path, URL or environment value does. Pure: no IO.
import path from "node:path";
import { withoutWrappers } from "./rules.mjs";

const PLAIN_NAME = /^[A-Za-z][\w.+-]{0,39}$/;

export function needsRule(u) {
  const plain = (s) => typeof s === "string" && PLAIN_NAME.test(s);
  const withNames = (base, ...names) => (names.every(plain) ? `${base}/${names.join("/")}` : base);
  switch (u?.kind) {
    case "command": {
      if (u.unparsed || !Array.isArray(u.words)) return "needs:command";
      const first = withoutWrappers(u.words)[0];
      return withNames("needs:command", typeof first === "string" ? path.basename(first) : null);
    }
    case "fetch": return "needs:fetch";
    case "mcp": return withNames("needs:mcp", u.server, u.tool);
    case "read": return "needs:read-outside";
    case "edit": return "needs:write-outside";
    default: return withNames("needs:tool", typeof u?.subject === "string" ? u.subject.split(/[:\s]/)[0] : null);
  }
}
