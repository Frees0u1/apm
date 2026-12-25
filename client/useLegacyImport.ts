import { useRpc, type useSettings } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import { importLegacy, legacyConfig, type settingsSchema } from "../shared/contracts";
import { useT } from "./i18n";
import { msg } from "./kit";

// One-time import of the pre-0.2.0 settings file. Runs once per host; legacyImported stops it for good.
export function useLegacyImport(state: ReturnType<typeof useSettings<typeof settingsSchema>>) {
  const t = useT();
  const read = useRpc(legacyConfig);
  const toast = useToast();
  const started = useRef(false);
  useEffect(() => {
    if (state.status !== "ready" || state.values.legacyImported || started.current) return;
    started.current = true;
    void (async () => {
      const r = await read({});
      // An unreadable file is reported once and not tried again; the user sets the repositories by hand.
      if (r.error) toast.error(t("settings.legacyImport.unreadable", { error: r.error }));
      if (await state.save(importLegacy(state.values, r.found), state.revision) && r.found?.repos.length) toast.show(t("settings.legacyImport.imported", { path: r.path }));
    })().catch((e) => toast.error(t("settings.legacyImport.failed", { error: msg(e) })));
  }, [state.status]); // eslint-disable-line react-hooks/exhaustive-deps -- once the settings are ready
}
