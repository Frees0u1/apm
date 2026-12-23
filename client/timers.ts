// Timers kept by key, so a component can ignore a repeat start and settle every pending one on unmount.
export function createKeyedTimers() {
  const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; fn: () => void }>();
  return {
    // Returns false and does nothing when a timer already runs for `key`.
    start(key: string, ms: number, fn: () => void): boolean {
      if (pending.has(key)) return false;
      pending.set(key, { timer: setTimeout(() => { pending.delete(key); fn(); }, ms), fn });
      return true;
    },
    // Runs every pending callback now, once, and stops its timer: work that must still happen when the owner goes away.
    flushAll() {
      const all = [...pending.values()];
      pending.clear();
      for (const t of all) { clearTimeout(t.timer); t.fn(); }
    },
    size: () => pending.size,
  };
}

// One timer slot: `set` cancels the timer it replaces, so an old callback never fires after a newer one was scheduled.
export function createSlotTimer() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    set(ms: number, fn: () => void) {
      clearTimeout(timer);
      timer = setTimeout(() => { timer = undefined; fn(); }, ms);
    },
    clear() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
