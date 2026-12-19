// One classifier for a broken connection to the Paseo host. A transport error says nothing about the request itself:
// the same request can work after a reconnect. Used by launch.mjs (start retry) and the Paseo backend (in-tick reconnect).
const TRANSPORT = /disconnect|timeout|timed out|websocket|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|socket hang up|transport closed|transport not connected|code 1006/i;

export const isTransportError = (error) => TRANSPORT.test(String(error?.message ?? error));
