// Timers kept by key, so a component can ignore a repeat start and cancel every pending one on unmount.
export function createKeyedTimers() {
  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  return {
    // Returns false and does nothing when a timer already runs for `key`.
    start(key: string, ms: number, fn: () => void): boolean {
      if (pending.has(key)) return false;
      pending.set(key, setTimeout(() => { pending.delete(key); fn(); }, ms));
      return true;
    },
    clear(key: string) {
      const t = pending.get(key);
      if (t !== undefined) clearTimeout(t);
      pending.delete(key);
    },
    clearAll() {
      for (const t of pending.values()) clearTimeout(t);
      pending.clear();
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
