import os from "node:os";
import { ignore } from "../shared/ignore.mjs";

// The user name and the user id of this machine; empty when the system cannot tell.
export function machineUser() {
  try {
    const { username, uid } = os.userInfo();
    return { user: username, uid };
  } catch {
    return { user: "", uid: -1 };
  }
}

// Paths into local configuration and the per-user temp folder. A generic path in the root temp folder is not here: see machineTempPath.
export const LOCAL_CONFIG_PATTERN = "~\\/(?:\\.paseo|\\.config|\\.local|\\.ssh|\\.aws)\\/|\\/opt\\/homebrew\\/|\\/usr\\/local\\/Cellar\\/|(?<![A-Za-z0-9._-])\\/(?:private\\/)?var\\/folders\\/";

// A path in the root temp folder that holds the user name or the user id of this machine as a whole token. A user name
// shorter than three characters is left out: it would match common words. A user id is always a whole token. Returns
// null when there is no value to look for. A path in quotes may hold spaces and runs to the closing quote; an unquoted
// path ends at a space.
export function machineTempPath({ user, uid }, flags = "i") {
  const name = String(user ?? "");
  const id = Number.isInteger(uid) && uid >= 0 ? String(uid) : "";
  const tokens = [name.length >= 3 ? name : "", id].filter(Boolean).map((v) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!tokens.length) return null;
  const root = "\\/(?:private\\/)?tmp\\/";
  const token = `(?<![A-Za-z0-9])(?:${tokens.join("|")})(?![A-Za-z0-9])`;
  return new RegExp(`(?<=["'\\x60])${root}[^"'\\x60\\n]*?${token}[^"'\\x60\\n]*|(?<![A-Za-z0-9._-])${root}[^\\s"'\\x60]*?${token}[^\\s"'\\x60]*`, flags);
}

// Categories only. The rejected values must not appear in diagnostics.
export function privateContent(text, { home = os.homedir(), hostname = os.hostname(), user = machineUser().user, uid = machineUser().uid } = {}) {
  if (typeof text !== "string") return [];
  const temp = machineTempPath({ user, uid });
  const rules = [
    // A home root counts only at the start of a path: a URL path such as /<repo>/home/<lang>/ has a name before it (file:///home/<user>/ still matches).
    ["home path", /(?:(?<![A-Za-z0-9._~-])(?:\/Users\/[^/\s"'\x60]+\/|\/home\/[^/\s"'\x60]+\/)|[A-Za-z]:\\Users\\[^\\\s"'\x60]+\\)/i.test(text) || (!!home && text.includes(home))],
    ["local configuration", new RegExp(LOCAL_CONFIG_PATTERN, "i").test(text) || !!temp?.test(text)],
    ["local hostname", !!hostname && hostname.length > 3 && text.toLowerCase().includes(hostname.toLowerCase())],
    ["local network address", /\b(?:localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/i.test(text)],
    ["credential", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~-]{20,})\b/i.test(text)
      // Case-sensitive formats: private-key headers, AWS, Slack, Google, npm and GitLab tokens.
      || /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|\bA[KS]IA[0-9A-Z]{16}\b|\bxox[abeprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{35}|\bnpm_[A-Za-z0-9]{36}\b|\bglpat-[A-Za-z0-9_-]{20,}/.test(text)],
  ];
  return rules.filter(([, found]) => found).map(([name]) => name);
}

export function assertPublicText(text, options) {
  const kinds = new Set(privateContent(text, options));
  // GitHub's JSON input may escape slashes or encode characters as Unicode. Check
  // decoded string values too so a normal JSON serializer cannot evade the guard.
  let root = null;
  try { root = JSON.parse(text); } catch { ignore("text that is not JSON is checked as plain text only", "parse error; its message can quote the checked text"); root = null; }
  if (root !== null) {
    const todo = [root];
    while (todo.length) {
      const item = todo.pop();
      if (typeof item === "string") for (const kind of privateContent(item, options)) kinds.add(kind);
      else if (item && typeof item === "object") todo.push(...Object.keys(item), ...Object.values(item));
    }
  }
  if (kinds.size) throw Object.assign(new Error(`GitHub publication refused: possible private information (${[...kinds].join(", ")}). Remove it locally and retry.`), { code: "PRIVATE_CONTENT", kinds: [...kinds] });
}
