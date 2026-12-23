// The latest value of a prop or callback, readable from a timer, a listener or an effect with a stable identity.
// The ref follows the value after every render, in a layout effect, so a later callback never reads a stale one.
import { useLayoutEffect, useRef, type RefObject } from "react";

export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => { ref.current = value; });
  return ref;
}
