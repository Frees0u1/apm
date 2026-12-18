// The toolbar's three statuses in words (docs/design.md 2.1): live updates, quota burn rate and the APM engine.
// Pure steps over the data the board already has; the toolbar and its Status sheet draw from them, so a state never
// depends on a color or a hover to be read.
import { speedText, worstSpeedBand, type ProviderSpeed } from "./burn-rate.ts";
import { ENGINE, engineHeader, type EngineStatus } from "./panel.ts";

export type StatusLevel = "ok" | "warn" | "danger" | "muted";
export type StatusKey = "engine" | "quota" | "live";
export type StatusItem = {
  key: StatusKey;
  // The row's name in the Status sheet and the wide toolbar.
  name: string;
  // The state in words.
  state: string;
  // One line of detail.
  detail: string;
  level: StatusLevel;
  // The state as a short condition for the compact button, e.g. "Quota high".
  short: string;
};

export function liveStatus(live: boolean, unavailable: boolean): StatusItem {
  const base = { key: "live", name: "Live updates" } as const;
  if (unavailable) return { ...base, state: "Unavailable", detail: "The board cannot hear GitHub; it checks every minute.", level: "warn", short: "Live unavailable" };
  if (live) return { ...base, state: "On", detail: "GitHub changes arrive at once.", level: "ok", short: "Live on" };
  return { ...base, state: "Off, checks every minute", detail: "Set a webhook in Settings for instant updates.", level: "muted", short: "Live off" };
}

const WORD = { success: "On pace", warning: "High", danger: "Over limit" } as const;
// `rows` is the current speed of each provider with a quota window (shared/burn-rate.ts); null while the engine status loads.
// The state is the worst band's word and the fastest provider's speed; a provider with no speed adds no figure.
export function quotaStatus(rows: ProviderSpeed[] | null): StatusItem {
  const base = { key: "quota", name: "Quota burn rate" } as const;
  if (rows === null) return { ...base, state: "Loading", detail: "Reading the engine status.", level: "muted", short: "Quota loading" };
  if (!rows.length) return { ...base, state: "No estimate yet", detail: "No provider reports a session quota window.", level: "muted", short: "Quota unknown" };
  const one = (r: ProviderSpeed) => (r.speed ? `${r.provider} ${r.window} ${speedText(r.speed.perHour)} %/h${r.speed.redline == null ? "" : ` (red line ${speedText(r.speed.redline)})`}` : `${r.provider} ${r.window} no speed yet`);
  const detail = rows.map(one).join(" · ");
  const fastest = rows.filter((r) => r.speed).sort((x, y) => (y.speed!.ratio ?? 0) - (x.speed!.ratio ?? 0) || y.speed!.perHour - x.speed!.perHour)[0];
  if (!fastest) return { ...base, state: "No speed yet", detail, level: "muted", short: "Quota no speed" };
  const speed = `${speedText(fastest.speed!.perHour)} %/h`;
  const band = worstSpeedBand(rows);
  if (!band) return { ...base, state: speed, detail, level: "muted", short: `Quota ${speed}` };
  const word = WORD[band];
  const level: StatusLevel = band === "danger" ? "danger" : band === "warning" ? "warn" : "ok";
  return { ...base, state: `${word} · ${speed}`, detail, level, short: `Quota ${word.toLowerCase()} ${speed}` };
}

const LEVEL = { statusSuccess: "ok", statusWarning: "warn", statusDanger: "danger", foregroundMuted: "muted" } as const;

// `data` is the engine status once loaded; `failed` is a subscription that errored before any data came.
export function engineStatusItem(data: EngineStatus | null, failed: boolean, now: number): StatusItem {
  const base = { key: "engine", name: "APM engine" } as const;
  if (!data) {
    return failed
      ? { ...base, state: "Status unavailable", detail: "The board could not read the engine status.", level: "warn", short: "Status unavailable" }
      : { ...base, state: "Loading", detail: "Reading the engine status.", level: "muted", short: "Engine loading" };
  }
  const h = engineHeader(data, now);
  const s = ENGINE[h.state];
  const state = h.state === "draining" ? `Draining (${data.counts.runs} left)` : s.word;
  return { ...base, state, detail: h.line, level: LEVEL[s.color], short: /^engine/i.test(state) ? state : `Engine ${state.charAt(0).toLowerCase()}${state.slice(1)}` };
}

const RANK: Record<StatusLevel, number> = { danger: 2, warn: 1, ok: 0, muted: 0 };
// The compact button's word: "Status" while nothing needs attention, otherwise the worst condition in words.
// A tie keeps the order of `items`.
export function worstStatus(items: StatusItem[]): { word: string; level: StatusLevel; item: StatusItem | null } {
  let worst: StatusItem | null = null;
  for (const i of items) if (RANK[i.level] > 0 && (!worst || RANK[i.level] > RANK[worst.level])) worst = i;
  return worst ? { word: worst.short, level: worst.level, item: worst } : { word: "Status", level: "ok", item: null };
}
