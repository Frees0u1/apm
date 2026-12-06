// Types for paseo-connect.mjs, so the board's TypeScript can import it.
import type { PaseoApi } from "@getpaseo/client";
export declare const DEFAULT_LISTEN: string;
export declare const paseoHome: (env?: NodeJS.ProcessEnv) => string;
export declare const paseoUrl: (env?: NodeJS.ProcessEnv) => string;
export declare function readCredential(home?: string): string | undefined;
export type PaseoSdk = { DaemonClient: new (config: any) => { connect(): Promise<void>; close(): Promise<void> }; createPaseoApi(client: any): PaseoApi };
export declare function connectPaseo(sdk: PaseoSdk, opts?: { env?: NodeJS.ProcessEnv; clientId?: string; reconnect?: boolean }): Promise<{ api: PaseoApi; close(): Promise<void> }>;
