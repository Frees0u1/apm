// On web, react-native-web renders a Pressable with role link and no href as a div. A div has no native Enter activation,
// and the press responder leaves Enter to the browser. So a link-role control opens its target on Enter through this decision.
// Enter only: a native link does not activate on Space. A key repeat and a disabled control do nothing.
export const linkKeyActivates = (role: string | undefined, key: string, repeat: boolean, disabled: boolean, hasHref: boolean): boolean =>
  role === "link" && !hasHref && key === "Enter" && !repeat && !disabled;
