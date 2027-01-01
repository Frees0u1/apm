// Stands in for "@getpaseo/plugin/client" in the screenshot build: the RPC hooks are the SDK's own (the harness gives
// them a provider with fixture data); what the Paseo app injects at run time is a stub.
import { useCallback, useState } from "react";
export { useRpc, useSubscription } from "../../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";

import { liveAgents, settings } from "./fixtures.ts";
export function useSettings(def: { id: string; schema: { parse(v: unknown): unknown } }) {
  const [values, setValues] = useState(() => def.schema.parse(settings));
  const save = useCallback(async (v: unknown) => { setValues(v); return true; }, []);
  return { status: "ready" as const, values, revision: "1", saving: false, saveError: null, save, reset: async () => true, reload: async () => {} };
}
export const useAgents = () => liveAgents;
export const useHosts = () => [];
// Every call is recorded on the page, so `--check links` can count how often a link opened its target.
export const openExternalUrl = async (url: string) => {
  const page = globalThis as { __openedUrls?: string[] };
  (page.__openedUrls ??= []).push(url);
};
export const useTabState = <T,>(_k: string, initial: T) => useState(initial);
