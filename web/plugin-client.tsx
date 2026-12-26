// Stands in for "@getpaseo/plugin/client" in the browser build (web/build.mjs): the RPC hooks are the SDK's own, fed by the
// transport of web/transport.ts; the settings hook talks to /api/settings; what the Paseo app injects at run time is small here.
import { useCallback, useEffect, useRef, useState } from "react";
import type { ZodType } from "zod";
import type { SettingsDefinition } from "@getpaseo/plugin";
import type { SettingsState } from "@getpaseo/plugin/client";
import { createInvoke, createMux, createSettingsClient, type EventSourceFactory, type FetchLike, type SettingsRead } from "./transport.ts";
export { useRpc, useSubscription } from "../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";

const fetchApi: FetchLike = (url, init) => fetch(url, init);
export const invoke = createInvoke(fetchApi);
// One event stream carries every subscription and settings watch of the page (see web/transport.ts).
const mux = createMux(EventSource as unknown as EventSourceFactory, fetchApi);
export const subscribe = mux.subscribe;
const settingsApi = createSettingsClient(fetchApi, mux);

const RECONNECT_MS = 3000;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

type Loaded<Schema extends ZodType> = { status: "loading" } | { status: "error"; error: string } | { status: "invalid"; error: string; revision: string } | { status: "ready"; values: Schema["_output"]; revision: string };

export function useSettings<Schema extends ZodType>(def: SettingsDefinition<Schema>): SettingsState<Schema> {
  const [state, setState] = useState<Loaded<Schema>>({ status: "loading" });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const defRef = useRef(def);
  defRef.current = def;
  const stateRef = useRef(state);
  stateRef.current = state;

  const apply = useCallback((read: SettingsRead) => {
    if (read.status === "invalid") return setState({ status: "invalid", error: read.error, revision: read.revision });
    const parsed = defRef.current.schema.safeParse(read.values);
    setState(parsed.success ? { status: "ready", values: parsed.data, revision: read.revision } : { status: "invalid", error: parsed.error.message, revision: read.revision });
  }, []);

  const reload = useCallback(async () => {
    try {
      apply(await settingsApi.read(defRef.current.id));
    } catch (e) {
      setState({ status: "error", error: message(e) });
    }
  }, [apply]);

  // Read once, then follow the stream; a lost stream is opened again after a pause.
  useEffect(() => {
    let live = true;
    let off: (() => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const follow = () => {
      off = settingsApi.watch(def.id, apply, () => {
        if (live) timer = setTimeout(follow, RECONNECT_MS);
      });
    };
    void reload();
    follow();
    return () => {
      live = false;
      off?.();
      if (timer) clearTimeout(timer);
    };
  }, [def.id, apply, reload]);

  const write = useCallback(async (values: unknown, revision: string): Promise<boolean> => {
    setSaving(true);
    setSaveError(null);
    try {
      const out = await settingsApi.write(defRef.current.id, revision, values);
      if (out.status === "saved") {
        apply({ status: "ready", revision: out.revision, values: out.values });
        return true;
      }
      setSaveError(out.error);
      return false;
    } catch (e) {
      setSaveError(message(e));
      return false;
    } finally {
      setSaving(false);
    }
  }, [apply]);

  const save = useCallback((values: Schema["_output"], revision: string) => write(values, revision), [write]);
  // An invalid document is replaced by the schema's defaults, against the revision on display.
  const reset = useCallback(async () => {
    const now = stateRef.current;
    if (now.status !== "ready" && now.status !== "invalid") return false;
    const fresh = defRef.current.schema.safeParse({});
    if (!fresh.success) { setSaveError(fresh.error.message); return false; }
    return write(fresh.data, now.revision);
  }, [write]);

  return { ...state, saving, saveError, save, reset, reload } as SettingsState<Schema>;
}

// The page shows one host: this machine, which serves the page. The array is the same one every render.
const HOSTS = [{ serverId: "local", label: "local", status: "online" as const }];
export const useHosts = () => HOSTS;
// Live Paseo agents are not in the browser: the Agents tab shows the board's own line and no agent rows.
const NO_AGENTS: readonly never[] = [];
export const useAgents = () => NO_AGENTS;
export const openExternalUrl = async (url: string) => { window.open(url, "_blank", "noopener,noreferrer"); };
export const useTabState = <T,>(_tab: unknown, _schema: unknown, initial: T) => useState(initial);
