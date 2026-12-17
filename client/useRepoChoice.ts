import { useSettings } from "@getpaseo/plugin/client";
import { useState } from "react";
import { apmView } from "../shared/contracts";
import { pickRepo } from "./repo-scope";

// The repository the Board shows (docs/design.md 7.1). The last choice is kept in the `apm-view` store, apart from the
// plugin settings, so a switch never conflicts with an unsaved Settings form. An open Board reads the saved choice once,
// then keeps its own: a switch in another window does not move this one. A choice that cannot be saved still holds
// for the session.
export function useRepoChoice(repos: string[]): { repo: string; choose(repo: string): void } {
  const store = useSettings(apmView);
  const [own, setOwn] = useState<string | null>(null);
  const [adopted, setAdopted] = useState(false);
  if (!adopted && store.status === "ready") {
    setAdopted(true);
    if (store.values.repo) setOwn(store.values.repo);
  }
  const choose = (repo: string) => {
    setOwn(repo);
    setAdopted(true);
    if (store.status === "ready") void store.save({ repo }, store.revision).then((ok) => (ok ? undefined : store.reload()), () => undefined);
  };
  return { repo: pickRepo(repos, own), choose };
}
