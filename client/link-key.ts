// On web, react-native-web renders a Pressable with role link and no href as a div. A div has no native Enter activation,
// and the press responder leaves Enter to the browser. So a link-role control opens its target on Enter through this decision.
// Enter only: a native link does not activate on Space. A key repeat and a disabled control do nothing.
export const linkKeyActivates = (role: string | undefined, key: string, repeat: boolean, disabled: boolean, hasHref: boolean): boolean =>
  role === "link" && !hasHref && key === "Enter" && !repeat && !disabled;

export type KeyEv = { key: string; repeat?: boolean; defaultPrevented?: boolean; preventDefault?(): void; target?: unknown; currentTarget?: unknown };

// The web keydown handler of a link-role control. `next` is the caller's own onKeyDown: it runs first, and the two are chained.
// A caller that handled the key and called preventDefault() keeps it: the link does not open a second time.
// A key that a focusable child of the link sends up (its own Enter) is the child's: only the link's own focus counts.
export function linkKeyHandler(role: string | undefined, disabled: boolean, hasHref: boolean, onPress: (() => void) | null | undefined, next?: (e: KeyEv) => void) {
  return (e: KeyEv) => {
    next?.(e);
    if (e.defaultPrevented || e.target !== e.currentTarget) return;
    if (onPress && linkKeyActivates(role, e.key, !!e.repeat, disabled, hasHref)) { e.preventDefault?.(); onPress(); }
  };
}
