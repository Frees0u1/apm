/// <reference lib="dom" />
// The Agents tab prototype page (docs/design.md section 10): the real AgentsMatrix on fixture data, outside ApmScreen,
// so the board's tab bar stays as it is. A separate entry from harness.tsx, so `--ref` (Before images of a commit
// without the matrix) still builds. ?state=live|engine|replay|crowded|many|empty|loading|error &theme=light|dark &compact=1.
import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { AgentsMatrix } from "../../client/AgentsMatrix.tsx";
import { eventAt, freshIds, type MatrixData } from "../../client/agents-matrix.ts";
import { UiContext, type Ui } from "../../client/kit.tsx";
import { AGENT_STATES, agentsFixture, EVENTS, frameAt, NOW, type AgentsState } from "./agents-fixtures.ts";

const q = new URLSearchParams(location.search);
const dark = q.get("theme") === "dark";
const compact = q.get("compact") === "1";
const state = (AGENT_STATES as readonly string[]).includes(q.get("state") ?? "") ? (q.get("state") as AgentsState) : "live";
const colors = dark
  ? { surface0: "#18181b", surface1: "#1f1f23", surface2: "#27272a", border: "#3f3f46", foreground: "#fafafa", foregroundMuted: "#a1a1aa", accent: "#6d9bff", accentForeground: "#0b0b0d", statusSuccess: "#34d399", statusWarning: "#fbbf24", statusDanger: "#f87171" }
  : { surface0: "#ffffff", surface1: "#f4f4f5", surface2: "#ececee", border: "#d4d4d8", foreground: "#18181b", foregroundMuted: "#71717a", accent: "#2f6df6", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626" };
document.body.style.background = colors.surface0;
document.body.style.margin = "0";
const ui: Ui = { c: colors as Ui["c"], base: colors as Ui["c"], compact, touch: compact, reduceMotion: q.get("motion") === "reduce", multi: false };
const SPEEDS = [1, 4, 16];
const RANGES = ["Today", "#212", "Since PR 228 merged"];

function Prototype() {
  const fixture = useMemo(() => agentsFixture(state), []);
  const [at, setAt] = useState(fixture.at);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [range, setRange] = useState(0);
  const [prev, setPrev] = useState<MatrixData | null>(null);
  const live = at >= NOW;
  const data = live ? fixture.data : frameAt(eventAt(EVENTS, at));
  const move = (to: number) => { setPrev(data); setAt(to); };
  const next = () => {
    const i = eventAt(EVENTS, at) + 1;
    move(i < EVENTS.length ? EVENTS[i].at : NOW);
  };
  // Play steps event to event (a quiet gap is skipped), 1.2 s per event at 1×, and stops at now.
  useEffect(() => {
    if (!playing) return;
    if (at >= NOW) { setPlaying(false); return; }
    const id = setTimeout(next, 1200 / speed);
    return () => clearTimeout(id);
  });
  const fresh = useMemo(() => (data ? freshIds(prev?.cells ?? null, data.cells) : new Set<string>()), [prev, data]);
  return (
    <AgentsMatrix data={data} loading={live && fixture.loading} error={live ? fixture.error : null} onRetry={() => {}} fresh={fresh}
      replay={{
        range: RANGES[range], events: EVENTS, now: NOW, at, playing, speed,
        onScrub: move, onNext: next, onNow: () => { setPlaying(false); move(NOW); },
        onPlay: () => { if (!playing && at >= NOW) move(EVENTS[0].at); setPlaying(!playing); },
        onSpeed: () => setSpeed(SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length]),
        onRange: () => setRange((range + 1) % RANGES.length),
      }} />
  );
}

createRoot(document.getElementById("root")!).render(
  <UiContext.Provider value={ui}>
    <div style={{ height: "100vh", display: "flex", flexDirection: "column" }}><Prototype /></div>
  </UiContext.Provider>,
);
