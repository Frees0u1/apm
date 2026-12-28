/// <reference lib="dom" />
// The page the screenshot script opens: the real ApmScreen on react-native-web, the SDK's RPC hooks on fixture data.
// ?view=sidebar draws the rich sidebar entry on its own, at the host's sidebar width (&width=<px>).
// ?view=tasks|reviews|apm|stats|docs  &theme=light|dark  &compact=1 for a phone layout  &lang=<tag>.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { PluginRpcProvider } from "../../node_modules/@getpaseo/plugin/dist/client/rpc-context.js";
import { ApmScreen } from "../../client/Screen.tsx";
import { RichSidebar } from "../../client/Sidebar.tsx";
import { setLanguage, t } from "../../client/i18n/index.ts";
import { keptPut } from "../../client/kept-data.ts";
import { applyPreferenceWrite } from "../../client/language.ts";
import { ACTS, act, eventFor, fixtureFor, keptAnswers, REPO, reportZone, scenario, sidebarToday } from "./fixtures.ts";

const q = new URLSearchParams(location.search);
// The scenario "kept": the answers of an earlier session are in the kept store before the screen mounts (fixtures.ts keptAnswers).
for (const [name, answer] of keptAnswers()) keptPut(REPO, name, answer);
const lang = q.get("lang");
if (lang) setLanguage(lang);
(window as unknown as { __t?: typeof t }).__t = t;
const dark = q.get("theme") === "dark";
const colors = dark
  ? { surface0: "#18181b", surface1: "#1f1f23", surface2: "#27272a", border: "#3f3f46", foreground: "#fafafa", foregroundMuted: "#a1a1aa", accent: "#6d9bff", accentForeground: "#0b0b0d", statusSuccess: "#34d399", statusWarning: "#fbbf24", statusDanger: "#f87171" }
  : { surface0: "#ffffff", surface1: "#f4f4f5", surface2: "#ececee", border: "#d4d4d8", foreground: "#18181b", foregroundMuted: "#71717a", accent: "#2f6df6", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626" };
document.body.style.background = colors.surface0;
// The sheet stand-in (shim-ui.tsx) draws on the same colors, as the host sheet does.
(window as unknown as { __shotColors: typeof colors }).__shotColors = colors;
document.body.style.margin = "0";

// A call that changes the board (a move, a decision) is answered by act() and its events reach the open subscriptions.
const handlers = new Map<string, Set<(e: unknown) => void>>();
// Like the server, the call takes a round trip (the card shows "Moving…" meanwhile); the change applies when it settles and the event follows the answer.
const ROUND_TRIP_MS = 600;
const invoke = async (method: string, input?: unknown) => {
  // A fixed host zone and a stored zone, so the Settings capture does not depend on the machine.
  if (method === "apm.preferences.get") return { language: lang, timeZone: reportZone.zone, hostTimeZone: "Europe/Berlin", timeZoneSource: "settings" };
  if (method === "apm.preferences.set") return { ok: true };
  if (!ACTS.has(method)) return await fixtureFor(method, input);
  await new Promise((r) => setTimeout(r, ROUND_TRIP_MS));
  const done = act(method, (input ?? {}) as Record<string, unknown>);
  if (!done) return await fixtureFor(method, input);
  setTimeout(() => { for (const [name, event] of done.push) handlers.get(name)?.forEach((h) => h(event)); }, 0);
  return done.result;
};
// A subscription pushes its fixture event once (the APM view's four feeds); the others stay quiet.
// The scenario "feeds-down" refuses every subscription, so each view shows its error with Retry (docs/board.md, Loading).
const savedFeeds = new Map([
  ["apm.engine.status", "engineStatus"], ["apm.inbox", "inbox"], ["apm.runs", "runsFeed"],
  ["apm.runtime", "runtimeFeed"], ["apm.for-you", "forYouFeed"],
]);
if (scenario === "kept") {
  for (const [wire, name] of savedFeeds) {
    const entry = { savedAt: Date.now() - 300_000, value: eventFor(wire) };
    localStorage.setItem(`apm.kept.v1:${REPO}:${name}`, JSON.stringify(entry));
  }
}
const subscribe = ((name: string, _input: unknown, h: { event(e: unknown): void }) => {
  if (scenario === "kept" && name === "apm.for-you") throw new Error("the board server did not answer");
  if (scenario === "feeds-down") throw new Error("the board server did not answer");
  const raw = eventFor(name);
  // The sidebar counts Today from the start the client sent, and names it, as the server does (docs/board.md "Report day").
  const start = (_input as { dayStart?: number } | undefined)?.dayStart;
  const e = name === "apm.sidebar" && raw !== undefined && start !== undefined ? { ...(raw as object), ...sidebarToday(start) } : raw;
  let live = true;
  const push = (x: unknown) => live && h.event(x);
  if (!handlers.has(name)) handlers.set(name, new Set());
  handlers.get(name)!.add(push);
  if (e !== undefined && !(scenario === "kept" && savedFeeds.has(name))) setTimeout(() => push(e), 0);
  return Object.assign(() => { live = false; handlers.get(name)?.delete(push); }, { ready: Promise.resolve() });
}) as never;
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
// The zone switch of the day-change frames: the host saves a zone, the preference query updates, and both views move to the new day.
(window as unknown as { __setZone?: (zone: string) => Promise<void> }).__setZone = async (zone) => { reportZone.zone = zone; await applyPreferenceWrite(client, { timeZone: zone }); };

createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={client}>
    <PluginRpcProvider invoke={invoke} subscribe={subscribe}>
      {q.get("view") === "sidebar" ? (
        <div style={{ width: Number(q.get("width") ?? 320), minHeight: "100vh", padding: "8px 0", boxSizing: "border-box", background: dark ? "#131316" : "#f4f4f5" }}>
          <RichSidebar theme={{ colors } as never} host={{ id: "local", label: "local" }} layout={{ compact: q.get("compact") === "1", platform: "web" }} currentScreen={null} openScreen={() => {}} openPopover={() => {}} />
        </div>
      ) : <div style={{ height: "100vh", display: "flex" }}>
        <ApmScreen theme={{ colors }} host={{ id: "local", label: "local" }} layout={{ compact: q.get("compact") === "1", platform: "web" }} params={{ view: q.get("view") ?? "" }} navigation={{ openAgent: () => {} } as never} />
      </div>}
    </PluginRpcProvider>
  </QueryClientProvider>,
);
