// The engine's own Paseo daemon connection, shared by the CLI's engine tick
// (workflow/lib/engine/backends/paseo.mjs) and the board's server (server/paseo-connection.ts). It authenticates with
// the local credential the daemon writes at start, read again on every connect because a daemon restart rewrites it.
// The SDK comes in as an argument: the board imports it statically (its bundle), the CLI loads it on demand.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ignore } from "../shared/ignore.mjs";

export const DEFAULT_LISTEN = "127.0.0.1:6767";
export const paseoHome = (env = process.env) => env.PASEO_HOME || path.join(os.homedir(), ".paseo");
// The daemon's websocket URL: PASEO_LISTEN (host:port) or the default 127.0.0.1:6767.
export const paseoUrl = (env = process.env) => `ws://${env.PASEO_LISTEN || DEFAULT_LISTEN}/ws`;

// The local credential, or undefined when it is absent or malformed. Never logged.
export function readCredential(home = paseoHome()) {
  try {
    const token = fs.readFileSync(path.join(home, "local-credential"), "utf8").trim();
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : undefined;
  } catch (e) {
    ignore("no credential file means no daemon has started; connect reports that", e);
    return undefined;
  }
}

// sdk: { DaemonClient, createPaseoApi } from @getpaseo/client. Returns { api, client, close, reconnect }.
// `reconnect(delayMs)` waits, then makes a new client and API (a closed SDK client cannot connect again; the credential is read again),
// closes the old pair and returns { api, client }. `api`, `client` and `close` follow the newest pair.
export async function connectPaseo(sdk, { env = process.env, clientId = "apm-engine", reconnect = false } = {}) {
  const home = paseoHome(env);
  const open = async () => {
    const client = new sdk.DaemonClient({
      url: paseoUrl(env), clientId, clientType: "cli",
      localCredential: () => readCredential(home),
      reconnect: { enabled: reconnect, baseDelayMs: 1000, maxDelayMs: 30_000 },
    });
    try {
      await client.connect();
    } catch (e) {
      // A client that never connected is dropped here: nothing else holds it, so close it before the error goes on.
      await client.close().catch((closeErr) => ignore("closing a client that never connected; the connect error is the one thrown", closeErr));
      throw e;
    }
    return { api: sdk.createPaseoApi(client), client };
  };
  const shut = async (pair) => {
    await pair.api.dispose().catch((e) => ignore("shutting a pair down; a pair that is already gone needs nothing more", e));
    await pair.client.close().catch((e) => ignore("shutting a pair down; a pair that is already gone needs nothing more", e));
  };
  const conn = {
    ...(await open()),
    close: () => shut(conn),
    reconnect: async (delayMs = 0) => {
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const old = { api: conn.api, client: conn.client };
      const next = await open();
      conn.api = next.api;
      conn.client = next.client;
      await shut(old);
      return next;
    },
  };
  return conn;
}
