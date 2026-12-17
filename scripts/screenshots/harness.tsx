/// <reference lib="dom" />
// The page the screenshot script opens: the real ApmScreen on react-native-web, the SDK's RPC hooks on fixture data.
// ?view=sidebar draws the rich sidebar entry on its own, at the host's sidebar width (&width=<px>).
// ?view=tasks|reviews|apm|stats  &theme=light|dark  &compact=1 for a phone layout.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { PluginRpcProvider } from "../../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";
import { ApmScreen } from "../../client/Screen.tsx";
import { RichSidebar } from "../../client/Sidebar.tsx";
import { eventFor, fixtureFor } from "./fixtures.ts";

const q = new URLSearchParams(location.search);
const dark = q.get("theme") === "dark";
const colors = dark
  ? { surface0: "#18181b", surface1: "#1f1f23", surface2: "#27272a", border: "#3f3f46", foreground: "#fafafa", foregroundMuted: "#a1a1aa", accent: "#6d9bff", accentForeground: "#0b0b0d", statusSuccess: "#34d399", statusWarning: "#fbbf24", statusDanger: "#f87171" }
  : { surface0: "#ffffff", surface1: "#f4f4f5", surface2: "#ececee", border: "#d4d4d8", foreground: "#18181b", foregroundMuted: "#71717a", accent: "#2f6df6", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626" };
document.body.style.background = colors.surface0;
document.body.style.margin = "0";

const invoke = async (method: string) => await fixtureFor(method);
// A subscription pushes its fixture event once (the APM view's four feeds); the others stay quiet.
const subscribe = ((name: string, _input: unknown, h: { event(e: unknown): void }) => {
  const e = eventFor(name);
  let live = true;
  if (e !== undefined) setTimeout(() => live && h.event(e), 0);
  return Object.assign(() => { live = false; }, { ready: Promise.resolve() });
}) as never;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
      {q.get("view") === "sidebar" ? (
        <div style={{ width: Number(q.get("width") ?? 320), minHeight: "100vh", padding: "8px 0", boxSizing: "border-box", background: dark ? "#131316" : "#f4f4f5" }}>
          <RichSidebar theme={{ colors } as never} host={{ id: "local", label: "local" }} layout={{ compact: q.get("compact") === "1", platform: "web" }} currentScreen={null} openScreen={() => {}} openPopover={() => {}} />
        </div>
      ) : <div style={{ height: "100vh", display: "flex" }}>
        <ApmScreen theme={{ colors }} host={{ id: "local", label: "local" }} layout={{ compact: q.get("compact") === "1", platform: "web" }} params={{ view: q.get("view") ?? "" }} />
      </div>}
    </PluginRpcProvider>
  </QueryClientProvider>,
);
