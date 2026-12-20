import { useEffect, useRef } from "react";
import { Platform } from "react-native";
import { cssEscaper, noteOpener, resolveOpener, type FocusDoc, type Opener } from "./focus-opener";

const doc = () => (Platform.OS === "web" ? (globalThis as { document?: FocusDoc }).document : undefined);

// A page that hides or replaces a view while a sub-page is open drops keyboard focus. `remember` (call it on the press
// that opens the sub-page) notes the focused control; when `away` turns false again, focus goes back to it (web only).
// An opener that was unmounted meanwhile is found again by its accessible name (focus-opener.ts).
export function useFocusReturn(away: boolean): () => void {
  const opener = useRef<Opener | null>(null);
  const wasAway = useRef(false);
  useEffect(() => {
    if (wasAway.current && !away) resolveOpener(opener.current, doc(), cssEscaper(globalThis))?.focus();
    if (!away) opener.current = null;
    wasAway.current = away;
  }, [away]);
  return () => { opener.current = noteOpener(doc()); };
}
