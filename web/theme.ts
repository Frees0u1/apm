// The two palettes of the browser page: the host tokens that the board reads from `theme.colors`. The page follows the
// system color scheme (prefers-color-scheme); there is no setting for it.
export type Colors = {
  surface0: string; surface1: string; surface2: string; border: string; foreground: string; foregroundMuted: string;
  accent: string; accentForeground: string; statusSuccess: string; statusWarning: string; statusDanger: string;
};

export const LIGHT: Colors = {
  surface0: "#ffffff", surface1: "#f4f4f5", surface2: "#ececee", border: "#d4d4d8", foreground: "#18181b", foregroundMuted: "#71717a",
  accent: "#2f6df6", accentForeground: "#ffffff", statusSuccess: "#16a34a", statusWarning: "#d97706", statusDanger: "#dc2626",
};
export const DARK: Colors = {
  surface0: "#18181b", surface1: "#1f1f23", surface2: "#27272a", border: "#3f3f46", foreground: "#fafafa", foregroundMuted: "#a1a1aa",
  accent: "#6d9bff", accentForeground: "#0b0b0d", statusSuccess: "#34d399", statusWarning: "#fbbf24", statusDanger: "#f87171",
};

// The sheet of plugin-ui.tsx draws on the colors that are current when it renders, as the host sheet does.
let current: Colors = LIGHT;
export const setColors = (colors: Colors) => { current = colors; };
export const getColors = () => current;

// Below this width the board uses its compact (phone) layout.
export const PHONE_WIDTH = 700;
