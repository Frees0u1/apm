import { useEffect, useRef } from "react";
import { Platform } from "react-native";

type Focusable = { focus(): void };

// A page that hides its form while a sub-page is open drops keyboard focus. `remember` (call it on the press that
// opens the sub-page) notes the focused control; when `away` turns false again, focus goes back to it (web only).
export function useFocusReturn(away: boolean): () => void {
  const opener = useRef<Focusable | null>(null);
  const wasAway = useRef(false);
  useEffect(() => {
    if (wasAway.current && !away) opener.current?.focus();
    if (!away) opener.current = null;
    wasAway.current = away;
  }, [away]);
  return () => {
    opener.current = Platform.OS === "web" ? (globalThis as { document?: { activeElement: Focusable | null } }).document?.activeElement ?? null : null;
  };
}
