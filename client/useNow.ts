import { useEffect, useState } from "react";

// The current time as state, refreshed every `intervalMs`, so a component can read the clock without calling Date.now()
// in render (react-hooks/purity). The default 30 s keeps minute-grained age labels (`age()`) current; a countdown that shows
// seconds passes 1000. Pass `null` to stop ticking (the value then stays as it was).
export function useNow(intervalMs: number | null = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (intervalMs == null) return;
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

// The time right now, for an event handler that needs a fresh reading (`useNow` can be up to one interval old).
export const nowMs = (): number => Date.now();
