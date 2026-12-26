// Backend factory: selects and opens a launcher backend by kind, checks kit integrity after connecting and before
// use, disposes the backend once before closing the connection on every exit, and keeps the Paseo SDK load lazy.
import { firstLine } from "../../../../shared/helpers.mjs";
import { agentProjectName, cliUsageRunner, connectEngine, DRAFT_REQUEST_TITLE, PASEO_KIND, paseoBackend, withBackend as withDisposedBackend, withPaseo } from "./paseo.mjs";

export { agentProjectName, DRAFT_REQUEST_TITLE };
export const DEFAULT_BACKEND_KIND = PASEO_KIND;

const BACKENDS = {
  [PASEO_KIND]: {
    connect: (opts) => connectEngine(opts),
    create: (conn, { reconnect = false, cliUsage = false, log = () => {} }) =>
      paseoBackend(conn.api, {
        client: conn.client,
        ...(reconnect ? { reconnect: conn.reconnect } : {}),
        ...(cliUsage ? { cliUsage: typeof cliUsage === "function" ? cliUsage : cliUsageRunner() } : {}),
        log,
      }),
    connectError: (e) => (e?.code === "NO_SDK" ? e.message : `could not connect to the Paseo daemon: ${firstLine(e?.message || e)}`),
  },
};

export const isBackendKind = (kind) => typeof kind === "string" && Object.hasOwn(BACKENDS, kind);

// Opens a backend of `kind` (default: "paseo"), checks the kit after connecting and before creating or using the
// backend, runs fn(backend), disposes the backend once, and closes the connection on every exit (return or throw).
// Unknown kinds are rejected before connecting. With `enabled: false`, never connects and passes null to fn.
// With `optional: true`, a connection error is handled via onOptionalError (if given) and passes null to fn.
// A null connection runs fn(null) with no cleanup.
export async function withBackend(optionsOrFn, maybeFn) {
  const opts = typeof optionsOrFn === "function" ? {} : (optionsOrFn ?? {});
  const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
  const {
    kind = DEFAULT_BACKEND_KIND,
    enabled = true,
    optional = false,
    onOptionalError = null,
    reconnect = false,
    cliUsage = false,
    connectOptions = {},
    connect = null,
    backendOf = null,
    checkKit = null,
    fail = null,
    log = () => {},
  } = opts;
  if (!isBackendKind(kind)) {
    throw new Error(`unknown backend kind "${String(kind)}" (supported: ${Object.keys(BACKENDS).join(", ")})`);
  }
  if (!enabled) return fn(null);
  const entry = BACKENDS[kind];
  const open = async () => {
    try {
      return await (connect ? connect(connectOptions) : entry.connect(connectOptions));
    } catch (e) {
      if (optional) {
        onOptionalError?.(e);
        return null;
      }
      const msg = entry.connectError(e);
      if (fail) fail(msg);
      throw Object.assign(new Error(msg), { cause: e, ...(e?.code ? { code: e.code } : {}) });
    }
  };
  return withPaseo(open, async (conn) => {
    if (!conn) return fn(null);
    checkKit?.();
    const backend = backendOf ? backendOf(conn) : entry.create(conn, { reconnect, cliUsage, log });
    return withDisposedBackend(backend, fn);
  });
}
