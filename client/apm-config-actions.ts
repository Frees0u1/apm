// Pure logic of the APM configuration page (docs/design.md 9.4) that needs care: whether a profile choice asks first, the single-flight
// guard of the write buttons, the timed Confirm revoke, and the focus move of Change in profile. No React, so node tests cover every branch.
import type { FocusDoc, Focusable } from "./focus-opener";
import { EXPERIMENTS_KEY, EXPERIMENTS_REFUSAL, splitKey } from "../shared/config-schema.mjs";
import { splitSave } from "../shared/panel-settings.ts";
import type { ConfigView } from "../shared/panel.ts";

// Choosing another profile while edits are unsaved asks first: the edits belong to the active profile.
export const profileChoice = (edits: number): "ask" | "switch" => (edits > 0 ? "ask" : "switch");

// One write at a time per action id. `run` returns false, and does nothing, while a write with the same id is still running.
export type Flight = { busy(id: string): boolean; run(id: string, write: () => Promise<unknown>, onChange?: () => void): Promise<boolean> };
export function createFlight(): Flight {
  const running = new Set<string>();
  return {
    busy: (id) => running.has(id),
    async run(id, write, onChange) {
      if (running.has(id)) return false;
      running.add(id);
      onChange?.();
      try {
        await write();
      } finally {
        running.delete(id);
        onChange?.();
      }
      return true;
    },
  };
}

// Confirm revoke: the first press arms one row, a press on the same row confirms, a press on another row re-arms there,
// and the armed row falls back after `ms` (`null`: it stays armed until `clear()`). `press(id, timeoutMs)` overrides `ms` for that press,
// and `setMs` changes the timeout of the armed row and of later presses. `timers` is injected, so tests use mock timers.
export const REVOKE_CONFIRM_MS = 4000;
export type Timers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
type Confirm = {
  armed(): string | null;
  press(id: string, timeoutMs?: number | null): "arm" | "confirm";
  clear(): void;
  setMs(ms: number | null): void;
  dispose(): void;
};
export function createConfirm(timers: Timers, onChange: (armed: string | null) => void, initialMs: number | null = REVOKE_CONFIRM_MS): Confirm {
  let armed: string | null = null;
  let handle: unknown = null;
  let ms = initialMs;
  const stop = () => { if (handle !== null) timers.clear(handle); handle = null; };
  const set = (id: string | null) => { armed = id; onChange(id); };
  const start = (after: number | null) => {
    stop();
    if (after !== null) handle = timers.set(() => { handle = null; set(null); }, after);
  };
  return {
    armed: () => armed,
    press(id, timeoutMs = ms) {
      stop();
      if (armed === id) { set(null); return "confirm"; }
      set(id);
      start(timeoutMs);
      return "arm";
    },
    clear() { stop(); if (armed !== null) set(null); },
    setMs(next) { ms = next; if (armed !== null) start(next); },
    dispose: stop,
  };
}

// Change in profile: the control carrying the row's key as its accessible name takes focus. A stepper row has no such control,
// so its Increase button takes focus: the caller gives that button's label, in the board language, as the stepper has it. Without a document, nothing moves.
export function focusRowControl(key: string, doc: FocusDoc | undefined, escape: (s: string) => string, increaseLabel: string): Focusable | null {
  const el = doc?.querySelector(`[aria-label="${escape(key)}"]`) ?? doc?.querySelector(`[aria-label="${escape(increaseLabel)}"]`) ?? null;
  el?.focus();
  return el;
}

// Hand-edit keys that the board never writes (server/settings.mjs): top-level `experiments` or `repos.<owner/repo>.experiments`.
export function isHandEditKey(key: string): boolean {
  const parts = splitKey(key);
  return parts[0] === EXPERIMENTS_KEY || (parts[0] === "repos" && parts.includes(EXPERIMENTS_KEY));
}

// Save one draft to the homes of its keys (workflow/spec/config.md, P9): the profile keys with `apm.profile.save`, the settings keys
// with `apm.settings.save` (one write for the top level, one for each `repos.<owner/repo>` section). Hand-edit keys are refused before
// any RPC call and stay in the draft with the refusal text. The writes run one after the other and a failure does not stop the next one:
// each target answers for itself. `saved` lists the keys that are written, so the page drops only those from the draft; the keys of a
// failed write stay in it, with the error of their target.
type SaveRpcs = { profile(name: string, changes: Record<string, unknown>): Promise<unknown>; settings(changes: Record<string, unknown>, settingsRepo?: string): Promise<unknown> };
type SaveOutcome = { saved: string[]; targets: string[]; failed: { target: string; keys: string[]; error: string }[] };
const SETTINGS_FILE ="settings.yml";
export async function runSaves(view: Pick<ConfigView, "profile" | "selection" | "sources">, edits: Record<string, unknown>, rpcs: SaveRpcs, errorText: (e: unknown) => string): Promise<SaveOutcome> {
  const refused: string[] = [];
  const allowed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(edits)) {
    if (isHandEditKey(key)) refused.push(key);
    else allowed[key] = value;
  }
  const split = splitSave(view, allowed);
  const writes: { target: string; changes: Record<string, unknown>; run(): Promise<unknown> }[] = [];
  if (Object.keys(split.profile).length) writes.push({ target: view.profile ?? "", changes: split.profile, run: () => rpcs.profile(view.profile ?? "", split.profile) });
  for (const [section, changes] of Object.entries(split.settings).sort(([a], [b]) => a.localeCompare(b))) {
    writes.push({ target: section ? `${SETTINGS_FILE} · ${section}` : SETTINGS_FILE, changes, run: () => rpcs.settings(changes, section || undefined) });
  }
  const out: SaveOutcome = { saved: [], targets: [], failed: [] };
  for (const key of refused) out.failed.push({ target: key, keys: [key], error: EXPERIMENTS_REFUSAL });
  for (const w of writes) {
    try {
      await w.run();
      out.saved.push(...Object.keys(w.changes));
      out.targets.push(w.target);
    } catch (e) {
      out.failed.push({ target: w.target, keys: Object.keys(w.changes), error: errorText(e) });
    }
  }
  return out;
}
// A draft with a profile key and no selected profile cannot save: the profile keys have no file to go to.
export const needsProfile = (view: Pick<ConfigView, "profile" | "selection" | "sources">, edits: Record<string, unknown>): boolean => !view.profile && Object.keys(splitSave(view, edits).profile).length > 0;
// The names of the targets a draft saves to, as the footer and the confirm dialog show them: the profile, then settings.yml.
export function saveTargets(view: Pick<ConfigView, "profile" | "selection" | "sources">, edits: Record<string, unknown>): string {
  const split = splitSave(view, edits);
  return [...(Object.keys(split.profile).length ? [view.profile ?? ""] : []), ...(Object.keys(split.settings).length ? [SETTINGS_FILE] : [])].join(", ");
}

// The wide label column width for monospace SettingRow labels (docs/design.md 1.7, 9.4). Monospace dotted
// config keys are longer than prose labels, so they get a wider column; prose rows stay at 200 px.
export const MONO_LABEL_WIDTH = 280;

// Split a dotted config key at dot boundaries, keeping the dot with the segment before it.
// "dispatch.capacity.implementer" becomes ["dispatch.", "capacity.", "implementer"].
// A key with no dot returns as one segment. Empty segments stay, so the join never loses a dot.
export function splitDottedKey(key: string): string[] {
  if (!key.includes(".")) return [key];
  const parts = key.split(".");
  return parts.map((p, i) => (i < parts.length - 1 ? `${p}.` : p));
}

// The heading of the APM configuration page: the short localized title on compact,
// the full "title · repo" text on wide. The accessible name always stays the full text.
export function apmHeading(compact: boolean, title: string, full: string): string {
  return compact ? title : full;
}

// A renamed-key migration warning with its backticked command taken out.
// The text keeps the command without backticks, and `command` holds it for the copy row.
// A warning with no backticked span has a null command and keeps its text as is.
export type MigrationWarning = { text: string; command: string | null };
export function parseMigrationWarning(warning: string): MigrationWarning {
  const m = /`([^`]+)`/.exec(warning);
  if (!m) return { text: warning, command: null };
  return { text: warning.replace(/`([^`]+)`/g, "$1"), command: m[1] };
}

// The accessibility roles of a Banner (client/kit.tsx). A warning banner with children (a copy row)
// leaves the container role unset so assistive tech still finds the controls inside, and the message
// keeps the text role. All other banners keep the container role.
export function bannerRoles(tone: "danger" | "warning", hasChildren: boolean): { container: "text" | "alert" | undefined; messageText: "text" | undefined } {
  if (tone === "warning") {
    if (hasChildren) return { container: undefined, messageText: "text" };
    return { container: "text", messageText: undefined };
  }
  return { container: "alert", messageText: undefined };
}
