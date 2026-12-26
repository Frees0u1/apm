/// <reference lib="dom" />
// The browser page of the board (docs/board.md "Web server"): the real ApmScreen on react-native-web, with the Paseo
// client APIs replaced by web/plugin-client.tsx and web/plugin-ui.tsx. The theme follows the system color scheme; the
// layout is compact below PHONE_WIDTH.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { PluginRpcProvider } from "../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";
import { ApmScreen } from "../client/Screen.tsx";
import { invoke, subscribe } from "./plugin-client.tsx";
import { DARK, LIGHT, PHONE_WIDTH, setColors } from "./theme.ts";

const HOST = { id: "local", label: "local" };
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

// A value of a media query that follows the query as it changes.
function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const on = () => setMatches(list.matches);
    on();
    list.addEventListener("change", on);
    return () => list.removeEventListener("change", on);
  }, [query]);
  return matches;
}

function Page() {
  const dark = useMedia("(prefers-color-scheme: dark)");
  const compact = useMedia(`(max-width: ${PHONE_WIDTH - 1}px)`);
  const colors = dark ? DARK : LIGHT;
  setColors(colors); // before the children render: the sheet reads the current palette
  useEffect(() => { document.body.style.background = colors.surface0; }, [colors]);
  return (
    <div style={{ height: "100vh", display: "flex" }}>
      <ApmScreen theme={{ colors }} host={HOST} layout={{ compact, platform: "web" }} params={{ view: "" }} navigation={{ openAgent: () => {} } as never} />
    </div>
  );
}

document.body.style.margin = "0";
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <PluginRpcProvider invoke={invoke} subscribe={subscribe as never}>
      <Page />
    </PluginRpcProvider>
  </QueryClientProvider>,
);
