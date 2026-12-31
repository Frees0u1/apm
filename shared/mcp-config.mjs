// The parts of the mcp.servers config key that need no schema machinery: its constants and the checks of one entry
// that read two fields at once. The schema node is in config-schema.mjs; normative text: workflow/spec/config.md.

export const MCP_SERVER_TYPES = ["stdio", "http", "sse"];
export const MCP_DEFAULT_ROLES = ["implementer", "planner", "verifier", "reviewer"];
// A server name fits the permission entry `mcp <server>/<tool>`: no slash, space or dot.
export const MCP_SERVER_NAME_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]*$";
export const ENV_NAME_PATTERN = "^[A-Z_][A-Z0-9_]*$";
export const HEADER_NAME_PATTERN = "^[A-Za-z0-9][A-Za-z0-9-]*$";
// mcp.servers starts programs and names secrets, so a runtime override never sets it: only settings.yml does.
export const MCP_OVERRIDE_MESSAGE = "runtime override: mcp.* has its home in settings.yml (it starts programs and names secrets). Set it there: apm-flow settings set mcp.servers.<name> <value>.";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

const isHttpUrl = (url) => {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
};

// The rules of each mcp.servers entry that need two fields at once: the fields that a type needs and refuses, and an
// http(s) URL. The field types, names and roles are checked by the schema.
export function mcpServerErrors(servers) {
  const errors = [];
  if (!isObj(servers)) return errors;
  for (const [name, e] of Object.entries(servers)) {
    if (!isObj(e) || !MCP_SERVER_TYPES.includes(e.type)) continue;
    const at = `mcp.servers.${name}`;
    const own = e.type === "stdio" ? ["command", "args", "env"] : ["url", "headers"];
    const other = e.type === "stdio" ? ["url", "headers"] : ["command", "args", "env"];
    if (e.type === "stdio" && e.command === undefined) errors.push(`${at}: type stdio needs command`);
    if (e.type !== "stdio" && e.url === undefined) errors.push(`${at}: type ${e.type} needs url`);
    for (const k of other) if (e[k] !== undefined) errors.push(`${at}.${k}: not valid with type ${e.type} (${own.join(", ")} apply)`);
    if (e.type !== "stdio" && typeof e.url === "string" && !isHttpUrl(e.url)) errors.push(`${at}.url: must be an http or https URL`);
  }
  return errors;
}
