export type Read = { name: string; kind: "rpc" | "sub"; token: string; file: string; startedBy?: string };
export const SHELL: Read[];
export const TABS: { tab: string; reads: Read[] }[];
export const WORKER_READS: Set<string>;
export const NOT_TIMED: { name: string; file: string; why: string }[];
export const readsOfTab: (tab: string) => Read[];
export const TAB_NAMES: string[];
export const FIRST_CONTENT: Record<string, string[]>;
