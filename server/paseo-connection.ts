// The board's own Paseo daemon connection (docs/architecture-v2/02 spike S1: the server context has no PaseoApi
// outside handlers and hooks). The engine host uses it to find each repository's checkout among the workspaces.
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { connectPaseo } from "../shared/paseo-connect.mjs";

export const connectBoard = () => connectPaseo({ DaemonClient, createPaseoApi }, { clientId: "apm-board", reconnect: true });
