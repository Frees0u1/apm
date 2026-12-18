// DESIGN DRAFT ONLY: which burn-speed option the page draws, from ?burn=a|b|c. Removed once the maintainer chooses.
export type BurnDesign = "a" | "b" | "c";
const q = typeof location === "undefined" ? "" : (new URLSearchParams(location.search).get("burn") ?? "");
export const burnDesign: BurnDesign = q === "b" || q === "c" ? q : "a";
