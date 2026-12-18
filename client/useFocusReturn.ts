import { useEffect, useRef } from "react";
import { Platform } from "react-native";

type Focusable = { focus(): void; isConnected?: boolean; getAttribute?(name: string): string | null };
type Doc = { activeElement: Focusable | null; querySelector(selector: string): Focusable | null };
const doc = () => (Platform.OS === "web" ? (globalThis as { document?: Doc }).document : undefined);

// A page that hides or replaces a view while a sub-page is open drops keyboard focus. `remember` (call it on the press
// that opens the sub-page) notes the focused control; when `away` turns false again, focus goes back to it (web only).
// An opener that was unmounted meanwhile is found again by its accessible name.
export function useFocusReturn(away: boolean): () => void {
  const opener = useRef<{ el: Focusable; label: string | null } | null>(null);
  const wasAway = useRef(false);
  useEffect(() => {
    const o = opener.current;
    if (wasAway.current && !away && o) {
      const el = o.el.isConnected === false && o.label ? doc()?.querySelector(`[aria-label="${CSS.escape(o.label)}"]`) : o.el;
      el?.focus();
    }
    if (!away) opener.current = null;
    wasAway.current = away;
  }, [away]);
  return () => {
    const el = doc()?.activeElement;
    opener.current = el ? { el, label: el.getAttribute?.("aria-label") ?? null } : null;
  };
}
