import type { ToastApi } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { useT } from "./i18n/index.ts";
import { msg } from "./kit";
import type { WireMessage } from "../shared/i18n/render.mjs";

// Runs a write, shows what it said as a toast (or the error), and tracks which one is busy.
export function useAct(toast: ToastApi) {
  const t = useT();
  const [busy, setBusy] = useState<string | null>(null);
  // `onError` hears the refusal's message too: an optimistic write uses it to roll back and show the error where it was pressed.
  const act = async (key: string, fn: () => Promise<{ message?: string; msg?: WireMessage }>, done?: string, onError?: (message: string) => void) => {
    setBusy(key);
    try {
      const r = await fn();
      toast.show(done ?? (r.message ? t.message(r.msg, r.message) : t("common.done")), { variant: "success" });
      return true;
    } catch (e) {
      onError?.(msg(e));
      toast.error(msg(e));
      return false;
    } finally {
      setBusy(null);
    }
  };
  return { busy, act };
}
export type Act = ReturnType<typeof useAct>;
