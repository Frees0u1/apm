// Stands in for "@getpaseo/plugin/client" in the browser build (web/build.mjs): the RPC hooks are the SDK's own, fed by the
// transport of web/transport.ts; the settings hook talks to /api/settings; what the Paseo app injects at run time is small here.
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import type { ZodType } from "zod";
import type { SettingsDefinition } from "@getpaseo/plugin";
import type { SettingsState } from "@getpaseo/plugin/client";
import { createInvoke, createMux, createSettingsClient, createSettingsModel, type EventSourceFactory, type FetchLike } from "./transport.ts";
export { useRpc, useSubscription } from "../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";

const fetchApi: FetchLike = (url, init) => fetch(url, init);
export const invoke = createInvoke(fetchApi);
// One event stream carries every subscription and settings watch of the page (see web/transport.ts).
const mux = createMux(EventSource as unknown as EventSourceFactory, fetchApi);
export const subscribe = mux.subscribe;
const settingsApi = createSettingsClient(fetchApi, mux);

// One model for each store, shared by every hook that reads it: one watch on the stream, one state.
const models = new Map<string, ReturnType<typeof createSettingsModel>>();
const modelOf = (id: string) => {
  let model = models.get(id);
  if (!model) models.set(id, (model = createSettingsModel(settingsApi, id)));
  return model;
};

export function useSettings<Schema extends ZodType>(def: SettingsDefinition<Schema>): SettingsState<Schema> {
  const model = modelOf(def.id);
  const view = useSyncExternalStore(model.subscribe, model.getSnapshot);
  const { raw } = view;
  // Values that the schema refuses show as an invalid document, as the SDK hook does.
  const state = useMemo(() => {
    if (raw.status !== "ready") return raw;
    const parsed = def.schema.safeParse(raw.values);
    return parsed.success ? { status: "ready" as const, values: parsed.data, revision: raw.revision } : { status: "invalid" as const, error: parsed.error.message, revision: raw.revision };
  }, [raw, def.schema]);
  // An invalid document is replaced by the schema's defaults, against the revision on display.
  const reset = useCallback(async () => {
    const now = model.getSnapshot().raw;
    if (now.status !== "ready" && now.status !== "invalid") return false;
    const fresh = def.schema.safeParse({});
    return fresh.success ? model.write(fresh.data, now.revision) : false;
  }, [model, def.schema]);
  return { ...state, saving: view.saving, saveError: view.saveError, save: model.write, reset, reload: model.reload } as SettingsState<Schema>;
}

// The page shows one host: this machine, which serves it. The array is the same one every render.
const HOSTS = [{ serverId: "local", label: "local", status: "online" as const }];
export const useHosts = () => HOSTS;
// Live Paseo agents are not in the browser: the Agents tab shows the board's own line and no agent rows.
const NO_AGENTS: readonly never[] = [];
export const useAgents = () => NO_AGENTS;
export const openExternalUrl = async (url: string) => { window.open(url, "_blank", "noopener,noreferrer"); };
export const useTabState = <T,>(_tab: unknown, _schema: unknown, initial: T) => useState(initial);
