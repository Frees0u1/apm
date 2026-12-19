// `useState` whose value outlives the component: the For you tab unmounts when the user switches tabs, and a note or a
// question answer that was sent (and may still be refused) must be there when the card comes back. A write lands in the
// store even when the component is gone. The value is read by name, so a name belongs to one component.
import { useCallback, useRef, useState } from "react";

const store = new Map<string, unknown>();

export function keptRead<T>(name: string, init: T): T {
  return store.has(name) ? (store.get(name) as T) : init;
}
export function keptWrite<T>(name: string, init: T, next: T | ((prev: T) => T)): T {
  const value = typeof next === "function" ? (next as (prev: T) => T)(keptRead(name, init)) : next;
  store.set(name, value);
  return value;
}

export function useKept<T>(name: string, init: T) {
  const [value, setValue] = useState<T>(() => keptRead(name, init));
  const first = useRef(init);
  const set = useCallback((next: T | ((prev: T) => T)) => setValue(keptWrite(name, first.current, next)), [name]);
  return [value, set] as const;
}
