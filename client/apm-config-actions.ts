// Pure logic of the APM configuration page (docs/design.md 9.4) that needs care: whether a profile choice asks first, the single-flight
// guard of the write buttons, the timed Confirm revoke, and the focus move of Change in profile. No React, so node tests cover every branch.
import type { FocusDoc, Focusable } from "./focus-opener";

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
