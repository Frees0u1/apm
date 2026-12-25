// Types for paseo-connect.mjs, so the board's TypeScript can import it.
import type { PaseoApi, createPaseoApi } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { createHostClient } from "@getpaseo/client/node";
export declare const DEFAULT_LISTEN: string;
export declare const paseoHome: (env?: NodeJS.ProcessEnv) => string;
export declare const paseoUrl: (env?: NodeJS.ProcessEnv) => string;
export declare function readCredential(home?: string): string | undefined;
export declare function ownerSocket(home?: string, opts?: { env?: NodeJS.ProcessEnv; uid?: number | null; tmp?: string; exists?: (file: string) => boolean }): string | null;
export type PaseoSdk = { DaemonClient: new (config: ConstructorParameters<typeof DaemonClient>[0]) => { connect(): Promise<void>; close(): Promise<void> }; createPaseoApi(client: Parameters<typeof createPaseoApi>[0]): PaseoApi; createHostClient?: typeof createHostClient };
export declare function connectPaseo(sdk: PaseoSdk, opts?: { env?: NodeJS.ProcessEnv; clientId?: string; reconnect?: boolean }): Promise<{ api: PaseoApi; client: DaemonClient; close(): Promise<void> }>;
