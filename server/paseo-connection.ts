// The board's own Paseo daemon connection (the server context has no PaseoApi
// outside handlers and hooks). The engine host uses it to find each repository's checkout among the workspaces.
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createHostClient } from "@getpaseo/client/node";
import { connectPaseo } from "./paseo-connect.mjs";

export const connectBoard = () => connectPaseo({ DaemonClient, createPaseoApi, createHostClient }, { clientId: "apm-board", reconnect: true });
