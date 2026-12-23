import type { RequestImage } from "../shared/contracts";

// Removes `target` from the draft as it is now, not from the list a render showed: an image pasted or read meanwhile stays.
// An image no longer in the draft (it was sent) changes nothing.
export function withoutImage(current: readonly RequestImage[], target: RequestImage | undefined): RequestImage[] {
  if (!target) return [...current];
  return current.filter((img) => img.data !== target.data);
}
