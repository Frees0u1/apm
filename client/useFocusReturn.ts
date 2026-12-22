import { useEffect, useRef } from "react";
import { Platform } from "react-native";
import { cssEscaper, noteOpener, returnTarget, type FocusDoc, type Opener } from "./focus-opener";

const doc = () => (Platform.OS === "web" ? (globalThis as { document?: FocusDoc }).document : undefined);

// A page that hides or replaces a view while a sub-page is open drops keyboard focus. `remember` (call it on the press
// that opens the sub-page) notes the focused control; when `away` turns false again, focus goes back to it (web only).
// An opener that was unmounted meanwhile is found again by its accessible name (focus-opener.ts).
// `remember.skip()` (call it before the close) leaves that one return out, for a close that sends focus elsewhere.
export function useFocusReturn(away: boolean): (() => void) & { skip(): void } {
  const opener = useRef<Opener | null>(null);
  const wasAway = useRef(false);
  const skipped = useRef(false);
  useEffect(() => {
    if (wasAway.current && !away) returnTarget(opener.current, skipped.current, doc(), cssEscaper(globalThis))?.focus();
    if (!away) { opener.current = null; skipped.current = false; }
    wasAway.current = away;
  }, [away]);
  const remember = () => { opener.current = noteOpener(doc()); };
  remember.skip = () => { skipped.current = true; };
  return remember;
}
