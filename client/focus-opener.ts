// Pure part of the focus return (useFocusReturn.ts): which element gets focus when a sub-page closes. No React, so node tests cover every branch.
export type Focusable = { focus(): void; isConnected?: boolean; tagName?: string; getAttribute?(name: string): string | null };
export type Opener = { el: Focusable; label: string | null };
export type FocusDoc = { activeElement: Focusable | null; querySelector(selector: string): Focusable | null };

// What to remember when a control opens a sub-page: the focused element and its accessible name.
export const noteOpener = (doc: FocusDoc | undefined): Opener | null => {
  const el = doc?.activeElement;
  return el ? { el, label: el.getAttribute?.("aria-label") ?? null } : null;
};

// The element a closing sub-page returns focus to. `skipped` (the close sends focus elsewhere, e.g. About's Fix in Settings) returns nothing; the default is the remembered opener.
export const returnTarget = (o: Opener | null, skipped: boolean, doc: FocusDoc | undefined, escape: (s: string) => string): Focusable | null => (skipped ? null : resolveOpener(o, doc, escape));

// The escape for the attribute selector: the host's CSS.escape, or a fallback for quotes and backslashes where the host has no CSS global. Never reads CSS directly, so it cannot throw.
export const cssEscaper = (g: { CSS?: { escape?: (s: string) => string } }): ((s: string) => string) => {
  const native = g.CSS?.escape;
  return typeof native === "function" ? native :(s) => s.replace(/["\\]/g, "\\$&");
};

// The remembered element while it is still on the page; otherwise the element now carrying its accessible name (the view was remounted); else null.
export function resolveOpener(o: Opener | null, doc: FocusDoc | undefined, escape: (s: string) => string): Focusable | null {
  if (!o) return null;
  if (o.el.isConnected !== false) return o.el;
  return o.label && doc ? doc.querySelector(`[aria-label="${escape(o.label)}"]`) : null;
}

// When the focused element was unmounted, the page body holds focus. Then the control with this accessible name takes it; focus that is still on a control stays.
export function refocusIfLost(label: string, doc: FocusDoc | undefined, escape: (s: string) => string): Focusable | null {
  const active = doc?.activeElement;
  if (!doc || (active && active.tagName !== "BODY")) return null;
  return doc.querySelector(`[aria-label="${escape(label)}"]`);
}
