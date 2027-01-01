// The MCP servers that the engine gives to an agent at start (config key mcp.servers; workflow/spec/config.md).
// The config holds environment variable names only. This module reads their values from the engine's own environment,
// for one backend.create call. It stores nothing: the caller must not record the returned values.

import { MCP_DEFAULT_ROLES } from "../../../shared/config-schema.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

const selected = (e, role) => isObj(e) && e.enabled !== false && (Array.isArray(e.roles) && e.roles.length ? e.roles : MCP_DEFAULT_ROLES).includes(role);
// The names of the variables that an entry reads.
const variablesOf = (e) => (e.type === "stdio" ? (e.env ?? []) : Object.values(e.headers ?? {}));
const valuesOf = (names, env) => Object.fromEntries(names.map((n) => [n, env[n]]));

// One entry in the shape of Paseo's McpServerConfig; every variable has a value.
function resolveEntry(e, env) {
  if (e.type === "stdio") {
    return { type: "stdio", command: e.command, ...(e.args?.length ? { args: [...e.args] } : {}), ...(e.env?.length ? { env: valuesOf(e.env, env) } : {}) };
  }
  const headers = Object.entries(e.headers ?? {});
  return { type: e.type, url: e.url, ...(headers.length ? { headers: Object.fromEntries(headers.map(([h, n]) => [h, env[n]])) } : {}) };
}

// The text with every value of `servers` replaced, for an error message that a backend may build from its create options.
function redactMcpValues(text, servers) {
  const values = Object.values(servers ?? {}).flatMap((s) => [...Object.values(s.env ?? {}), ...Object.values(s.headers ?? {})]);
  return values.reduce((t, v) => (v ? t.split(v).join("[redacted]") : t), String(text ?? ""));
}

// A copy of a thrown value with the MCP values removed from its text. The thrown value stays as it was: a DOMException
// has a getter-only message, and a client can reject with a plain object. The copy keeps what the start handling reads
// (name, code, status, stderr). With no server selected, the value itself comes back.
export function redactedError(error, servers) {
  if (!Object.keys(servers ?? {}).length) return error;
  const text = typeof error?.message === "string" && error.message ? error.message : String(error ?? "");
  const copy = new Error(redactMcpValues(text, servers));
  for (const k of ["name", "code", "status"]) if (error?.[k] !== undefined) copy[k] = error[k];
  if (typeof error?.stderr === "string") copy.stderr = redactMcpValues(error.stderr, servers);
  return copy;
}

// Whether an error from backend.create is Paseo's refusal of `mcpServers` for a provider without support
// (`unsupportedMcpError`, thrown by agent-manager `requireExternalMcpSupport`). One matcher: the error code or name, or
// its text. The Paseo source was not readable for this matcher, so it is deliberately broad on the words "mcp" and
// "unsupported"/"not support", and narrow elsewhere: any other error keeps the normal start failure.
export function isUnsupportedMcpError(error) {
  // No trailing word boundary on "mcp": the words `mcpServers`, `mcp_servers` and `MCP_UNSUPPORTED` must match.
  const mcp = /mcp/i;
  const refused = /(unsupported|not[_ -]?support|do(?:es)? not support|don't support|doesn't support)/i;
  const id = `${error?.code ?? ""} ${error?.name ?? ""}`;
  if (mcp.test(id) && refused.test(id)) return true;
  const text = typeof error?.message === "string" ? error.message : String(error ?? "");
  return mcp.test(text) && refused.test(text);
}

// Splits the selected servers by the provider's `sessionMcp` value: "unsupported" keeps none back for the create (they are
// named in a run.mcp event), "supported" and "unknown" pass them all (workflow/spec/engine.md, MCP servers).
export function mcpForProvider(servers, support) {
  const names = Object.keys(servers ?? {});
  if (support === "unsupported" && names.length) return { pass: {}, heldBack: names };
  return { pass: servers ?? {}, heldBack: [] };
}

// The servers of `role` as Paseo `mcpServers` ({ <name>: { type, ... } }), and the servers left out because an
// environment variable has no value: [{ server, variables }] with names only.
export function sessionMcpServers(config, role, env = process.env) {
  const servers = {};
  const skipped = [];
  const declared = config?.mcp?.servers;
  if (!isObj(declared)) return { servers, skipped };
  for (const [name, e] of Object.entries(declared)) {
    if (!selected(e, role)) continue;
    const variables = [...new Set(variablesOf(e).filter((n) => typeof env?.[n] !== "string" || env[n] === ""))];
    if (variables.length) skipped.push({ server: name, variables });
    else servers[name] = resolveEntry(e, env);
  }
  return { servers, skipped };
}
