// The engine's own Paseo daemon connection, shared by the CLI's engine tick
// (workflow/lib/engine/backends/paseo.mjs) and the board's server (server/paseo-connection.ts). It uses the daemon's
// owner socket (Paseo 0.21.4 and later: a Unix socket only this user can open, no secret) when the socket is there.
// An older daemon has no socket: the connection then uses TCP and the local credential that daemon writes at start,
// read again on every connect because a daemon restart rewrites it.
// The SDK comes in as an argument: the board imports it statically (its bundle), the CLI loads it on demand.
import { createHash } from "node:crypto";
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

// The daemon's owner socket, or null when there is none (an older daemon, Windows). The path is the daemon's own rule:
// owner-<first 16 hex of sha256(home)>.sock in $XDG_RUNTIME_DIR/paseo, or in <temporary folder>/paseo-<uid>, or in
// /tmp/paseo-<uid> when that path is too long for a socket. A daemon with a password refuses a TCP client that has
// neither the password nor the old credential, and Paseo 0.22 writes no credential file: the socket is the way in.
export function ownerSocket(home = paseoHome(), { env = process.env, uid = process.getuid?.(), tmp = os.tmpdir(), exists = fs.existsSync } = {}) {
  if (typeof uid !== "number") return null;
  const name = `owner-${createHash("sha256").update(path.resolve(home)).digest("hex").slice(0, 16)}.sock`;
  const xdg = env.XDG_RUNTIME_DIR?.trim();
  const dirs = [xdg && path.isAbsolute(xdg) ? path.join(xdg, "paseo") : path.join(tmp, `paseo-${uid}`), path.join("/tmp", `paseo-${uid}`)];
  return dirs.map((d) => path.join(d, name)).find((f) => exists(f)) ?? null;
}

// sdk: { DaemonClient, createPaseoApi, createHostClient? } from @getpaseo/client (createHostClient: @getpaseo/client/node). Returns { api, client, close, reconnect }.
// `reconnect(delayMs)` waits, then makes a new client and API (a closed SDK client cannot connect again; the credential is read again),
// closes the old pair and returns { api, client }. `api`, `client` and `close` follow the newest pair.
export async function connectPaseo(sdk, { env = process.env, clientId = "apm-engine", reconnect = false } = {}) {
  const home = paseoHome(env);
  const open = async () => {
    const options = { clientId, clientType: "cli", reconnect: { enabled: reconnect, baseDelayMs: 1000, maxDelayMs: 30_000 } };
    // Looked up on every connect: a daemon that restarts makes its socket again.
    const socket = sdk.createHostClient ? ownerSocket(home, { env }) : null;
    const client = socket
      ? sdk.createHostClient(`unix://${socket}`, options)
      : new sdk.DaemonClient({ url: paseoUrl(env), ...options, localCredential: () => readCredential(home) });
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
