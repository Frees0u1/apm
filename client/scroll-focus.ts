// A shortcut that scrolls a page to one of its parts (Run settings: the selected profile, Capacity). The part may not have a layout yet (a
// cold read shows skeletons first, and Settings hides a section while another shows: it measures 0 then), so the request waits for the
// first real layout of its part, or runs at once when that offset is already known. No React: node tests run it.
type Scrollable = { scrollTo(o: { y: number; animated: boolean }): void };

export class ScrollFocus<K extends string> {
  private readonly offsets = new Map<K, number>();
  private pending: K | null = null;
  private node: Scrollable | null = null;

  // The callback ref of the scroll view.
  attach = (node: Scrollable | null) => { this.node = node; this.flush(); };

  // A shortcut asks for a part; a newer ask replaces an older one that never got its layout.
  want(to: K) { this.pending = to; this.flush(); }

  // A part was laid out at `y`. A part with no height is hidden: its offset is not real.
  laid(to: K, y: number, height: number) {
    if (height <= 0) return;
    this.offsets.set(to, y);
    this.flush();
  }

  private flush() {
    const to = this.pending;
    const y = to === null ? undefined : this.offsets.get(to);
    if (y === undefined || !this.node) return;
    this.pending = null;
    this.node.scrollTo({ y, animated: false });
  }
}
