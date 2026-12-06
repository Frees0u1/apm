// The engine's own Paseo daemon connection (docs/architecture-v2/02 spike S1), shared by the CLI's engine tick
// (workflow/lib/engine/backends/paseo.mjs) and the board's server (server/paseo-connection.ts). It authenticates with
// the local credential the daemon writes at start, read again on every connect because a daemon restart rewrites it.
// The SDK comes in as an argument: the board imports it statically (its bundle), the CLI loads it on demand.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_LISTEN = "127.0.0.1:6767";
export const paseoHome = (env = process.env) => env.PASEO_HOME || path.join(os.homedir(), ".paseo");
// The daemon's websocket URL: PASEO_LISTEN (host:port) or the default 127.0.0.1:6767.
export const paseoUrl = (env = process.env) => `ws://${env.PASEO_LISTEN || DEFAULT_LISTEN}/ws`;

// The local credential, or undefined when it is absent or malformed. Never logged.
export function readCredential(home = paseoHome()) {
  try {
    const token = fs.readFileSync(path.join(home, "local-credential"), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

// sdk: { DaemonClient, createPaseoApi } from @getpaseo/client. Returns { api, client, close }.
export async function connectPaseo(sdk, { env = process.env, clientId = "apm-engine", reconnect = false } = {}) {
  const home = paseoHome(env);
  const client = new sdk.DaemonClient({
    url: paseoUrl(env), clientId, clientType: "cli",
    localCredential: () => readCredential(home),
    reconnect: { enabled: reconnect, baseDelayMs: 1000, maxDelayMs: 30_000 },
  });
  await client.connect();
  const api = sdk.createPaseoApi(client);
  return {
    api,
    client,
    close: async () => {
      await api.dispose().catch(() => {});
      await client.close().catch(() => {});
    },
  };
}
