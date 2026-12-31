// The container style of the two cost lists (By role, By issue). Side by side on a wide view; one above the other on a phone, where
// the cards stretch to the full width of the section (`flex-start` in a column would shrink each card to its content width).
import { space } from "./tokens.ts";

export function costListsStyle(compact: boolean) {
  return compact
    ? ({ flexDirection: "column", alignItems: "stretch", gap: space[3] } as const)
    : ({ flexDirection: "row", alignItems: "flex-start", gap: space[3] } as const);
}
