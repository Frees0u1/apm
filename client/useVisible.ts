import { useCallback, useState } from "react";
import { Platform } from "react-native";

type Observer = { observe(el: unknown): void; disconnect(): void };
type ObserverCtor = new (cb: (entries: { isIntersecting: boolean }[]) => void) => Observer;
const Observe = (globalThis as { IntersectionObserver?: ObserverCtor }).IntersectionObserver;

// Whether the element is on screen, inside every scrolling parent too. Pass the result of `ref` as the element's `ref`.
// Where there is no IntersectionObserver (native, a test) an element counts as visible once it is mounted.
export function useVisible(): [(el: unknown) => (() => void) | undefined, boolean] {
  const watched = Platform.OS === "web" && Observe !== undefined;
  const [visible, setVisible] = useState(!watched);
  const ref = useCallback((el: unknown) => {
    if (!watched || !el || !Observe) return;
    const observer = new Observe((entries) => { for (const e of entries) setVisible(e.isIntersecting); });
    observer.observe(el);
    return () => observer.disconnect(); // React 19 runs this when the element goes
  }, [watched]);
  return [ref, visible];
}
