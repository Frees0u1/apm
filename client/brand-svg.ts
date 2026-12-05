// Pure Deep Space Blue three-peak brand SVG builders and tokens (issue #105).
// Self-contained inline SVGs only: no external fonts or image URLs, validated against Paseo's PluginSvgIcon rules,
// and strictly brand-only so workflow state colors (client/tint.ts) stay unchanged.
import type { PluginSvgIcon } from "@getpaseo/plugin";
import { isDarkSurface } from "./tint.ts";

export const BRAND_TOKENS = {
  midnight: "#0F1F6B",
  blue: "#3B82F6",
  ice: "#A7C7FF",
  ink: "#0B1933",
  dark: "#0B1427",
  white: "#FFFFFF",
  lightTile: "#F2F6FF",
  darkWordmark: "#F5F8FF",
  lightGradient: ["#0F1F6B", "#3B82F6", "#A7C7FF"] as const,
  darkGradient: ["#3159C7", "#69A5FF", "#C2D8FF"] as const,
} as const;

// Canonical three-peak ribbon geometry (320x120 coordinate space) and outlined APM wordmark (no external fonts).
const PEAK_LEFT = "M0 120 L47 62 Q66 37 85 62 L108 94 L93 120 Z";
const PEAK_RIGHT = "M227 120 L212 94 L235 62 Q254 37 273 62 L320 120 Z";
const PEAK_CENTER = "M58 120 L125 23 Q160 -22 195 23 L262 120 H225 Q207 120 197 105 L169 64 Q160 51 151 64 L123 105 Q113 120 95 120 Z";
const WORDMARK =
  "M0 78 L31 0 H52 L83 78 H62 L56 62 H26 L20 78 Z M32 46 H50 L41 21 Z " +
  "M94 0 H128 Q156 0 156 27 Q156 53 128 53 H114 V78 H94 Z M114 17 V36 H127 Q136 36 136 27 Q136 17 127 17 Z " +
  "M168 0 H188 L210 31 L232 0 H252 V78 H232 V31 L210 60 L188 31 V78 H168 Z";

function peakGroup(dark: boolean, idPrefix: string, transform: string): string {
  const [s0, s1, s2] = dark ? BRAND_TOKENS.darkGradient : BRAND_TOKENS.lightGradient;
  const l = `${idPrefix}-l`, r = `${idPrefix}-r`, m = `${idPrefix}-m`;
  return (
    `<g transform="${transform}">` +
    `<defs>` +
    `<linearGradient id="${l}" x1="0" y1="0" x2=".72" y2="1" gradientUnits="objectBoundingBox">` +
    `<stop stop-color="${s0}"/><stop offset=".55" stop-color="${s1}"/><stop offset="1" stop-color="${s2}"/>` +
    `</linearGradient>` +
    `<linearGradient id="${r}" x1="0" y1="0" x2="1" y2="1">` +
    `<stop stop-color="${s1}"/><stop offset="1" stop-color="${s2}"/>` +
    `</linearGradient>` +
    `<linearGradient id="${m}" x1=".15" y1="0" x2=".8" y2="1">` +
    `<stop stop-color="${s0}"/><stop offset=".53" stop-color="${s1}"/><stop offset="1" stop-color="${s2}"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<path d="${PEAK_LEFT}" fill="url(#${l})"/>` +
    `<path d="${PEAK_RIGHT}" fill="url(#${r})"/>` +
    `<path d="${PEAK_CENTER}" fill="url(#${m})"/>` +
    `</g>`
  );
}

// Square 32x32 transparent mark tuned for 16-24 px product navigation (Paseo sidebar icon).
export function apmSidebarSvg(dark: boolean, idPrefix = dark ? "apm-sb-d" : "apm-sb-l"): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" preserveAspectRatio="xMidYMid meet" role="img" aria-label="APM — Agent Program Manager">` +
    peakGroup(dark, idPrefix, "translate(1 10) scale(.09375)") +
    `</svg>`
  );
}

// Rounded Deep Space Blue app-icon tile (256x256 viewBox, >= 24% clear space) for the board toolbar emblem.
export function apmAppIconSvg(dark: boolean, idPrefix = dark ? "apm-tile-d" : "apm-tile-l"): string {
  const bg = dark ? BRAND_TOKENS.dark : BRAND_TOKENS.lightTile;
  const stroke = dark ? "#3159C7" : "#D6E4FF";
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" preserveAspectRatio="xMidYMid meet" role="img" aria-label="APM — Agent Program Manager">` +
    `<rect x="4" y="4" width="248" height="248" rx="54" fill="${bg}" stroke="${stroke}" stroke-width="6"/>` +
    peakGroup(dark, idPrefix, "translate(24 89.5) scale(.65)") +
    `</svg>`
  );
}

// Full horizontal lockup (638x160 viewBox, outlined wordmark) for Onboarding and wide branding surfaces (>= 140 CSS px).
export function apmLockupSvg(dark: boolean, idPrefix = dark ? "apm-lk-d" : "apm-lk-l"): string {
  const fill = dark ? BRAND_TOKENS.darkWordmark : BRAND_TOKENS.ink;
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 638 160" preserveAspectRatio="xMidYMid meet" role="img" aria-label="APM — Agent Program Manager">` +
    peakGroup(dark, idPrefix, "translate(20 20)") +
    `<path transform="translate(362 44)" fill="${fill}" fill-rule="evenodd" d="${WORDMARK}"/>` +
    `</svg>`
  );
}

const SIDEBAR_LIGHT: PluginSvgIcon = { svg: apmSidebarSvg(false) };
const SIDEBAR_DARK: PluginSvgIcon = { svg: apmSidebarSvg(true) };
export const TILE_LIGHT: PluginSvgIcon = { svg: apmAppIconSvg(false) };
export const TILE_DARK: PluginSvgIcon = { svg: apmAppIconSvg(true) };
export const LOCKUP_LIGHT: PluginSvgIcon = { svg: apmLockupSvg(false) };
export const LOCKUP_DARK: PluginSvgIcon = { svg: apmLockupSvg(true) };

// Paseo SidebarRow icon for the current host theme.
export function apmSidebarIcon(surface0: string): PluginSvgIcon {
  return isDarkSurface(surface0) ? SIDEBAR_DARK : SIDEBAR_LIGHT;
}
