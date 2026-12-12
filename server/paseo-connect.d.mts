// Types for paseo-connect.mjs, so the board's TypeScript can import it.
import type { PaseoApi, createPaseoApi } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
export declare const DEFAULT_LISTEN: string;
export declare const paseoHome: (env?: NodeJS.ProcessEnv) => string;
export declare const paseoUrl: (env?: NodeJS.ProcessEnv) => string;
export declare function readCredential(home?: string): string | undefined;
export type PaseoSdk = { DaemonClient: new (config: ConstructorParameters<typeof DaemonClient>[0]) => { connect(): Promise<void>; close(): Promise<void> }; createPaseoApi(client: Parameters<typeof createPaseoApi>[0]): PaseoApi };
export declare function connectPaseo(sdk: PaseoSdk, opts?: { env?: NodeJS.ProcessEnv; clientId?: string; reconnect?: boolean }): Promise<{ api: PaseoApi; client: Pick<DaemonClient, "listProjects" | "removeProject">; close(): Promise<void> }>;
