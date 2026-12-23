// The one two-step confirm of the Board: the first press arms an id, a press on the same id confirms. `ms` is the auto-disarm delay,
// `null` keeps the id armed until `clear()`. The timer stops on unmount. The logic lives in apm-config-actions.ts (no React, node tests).
import { useEffect, useState } from "react";
import { createConfirm, REVOKE_CONFIRM_MS } from "./apm-config-actions";

export function useConfirm(ms: number | null = REVOKE_CONFIRM_MS) {
  const [armed, setArmed] = useState<string | null>(null);
  const [confirm] = useState(() => createConfirm({ set: (fn, after) => setTimeout(fn, after), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) }, setArmed, ms));
  useEffect(() => confirm.dispose, [confirm]);
  return { armed, press: confirm.press, clear: confirm.clear, setMs: confirm.setMs };
}
