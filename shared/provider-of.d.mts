import type { AgentProvider } from "./agents.ts";

export const PROVIDER_ALIASES: Readonly<Record<string, AgentProvider>>;
export function providerOf(p: string | null | undefined): AgentProvider;
