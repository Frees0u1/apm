// Pure part of the PR image viewer (ImageViewer.tsx): zoom and pan arithmetic, the touch gesture, the move between images, and the key map. No React, so node tests cover it.
// A zoom is the shown size divided by the natural size, both in CSS pixels. Fit is the zoom that shows the whole image; 100% shows one image pixel for each screen pixel.

export type Size = { width: number; height: number };
type Point = { x: number; y: number };
export type View = { zoom: number; offset: Point };

// The most the viewer zooms past the larger of Fit and 100%.
const MAX_ZOOM_FACTOR = 8;
// One press of zoom in or zoom out.
const ZOOM_STEP = 1.5;

const positive = (n: number) => Number.isFinite(n) && n > 0;

// The zoom that shows the whole image in the box. An image or box with no size gives 1.
export function fitZoom(box: Size, image: Size): number {
  if (!positive(box.width) || !positive(box.height) || !positive(image.width) || !positive(image.height)) return 1;
  return Math.min(box.width / image.width, box.height / image.height);
}

// The zoom at which one image pixel covers one screen pixel (a screen with a pixel ratio of 2 shows the image at half its CSS size).
export const actualZoom = (pixelRatio: number): number => (positive(pixelRatio) ? 1 / pixelRatio : 1);

export const maxZoom = (fit: number, pixelRatio: number): number => Math.max(fit, actualZoom(pixelRatio)) * MAX_ZOOM_FACTOR;
// The zoom stays between Fit and the largest zoom.
export const clampZoom = (zoom: number, fit: number, pixelRatio: number): number => Math.min(maxZoom(fit, pixelRatio), Math.max(fit, zoom));

// One step in or out, kept between Fit and the largest zoom.
export const stepZoom = (zoom: number, dir: 1 | -1, fit: number, pixelRatio: number): number =>
  clampZoom(dir === 1 ? zoom * ZOOM_STEP : zoom / ZOOM_STEP, fit, pixelRatio);

// The offset is the move of the image centre from the box centre. An image smaller than the box on an axis stays centred on it;
// a larger one never leaves blank space beyond its edge.
export function clampOffset(offset: Point, zoom: number, image: Size, box: Size): Point {
  const room = (shown: number, inBox: number) => Math.max(0, (shown - inBox) / 2);
  const x = room(image.width * zoom, box.width);
  const y = room(image.height * zoom, box.height);
  // `+ 0` turns -0 into 0.
  return { x: Math.min(x, Math.max(-x, offset.x)) + 0, y: Math.min(y, Math.max(-y, offset.y)) + 0 };
}

// The offset that keeps the image point under `focal` (a point relative to the box centre) in place when the zoom changes.
export function zoomAround(offset: Point, from: number, to: number, focal: Point): Point {
  const k = from > 0 ? to / from : 1;
  return { x: focal.x - (focal.x - offset.x) * k, y: focal.y - (focal.y - offset.y) * k };
}

type Geometry ={ fit: number; pixelRatio: number; image: Size; box: Size };
// The zoom and offset after zoom `to` around `focal`, clamped. One place for the buttons (focal at the centre) and for pinch.
export function zoomTo(state: View, to: number, focal: Point, g: Geometry): View {
  const zoom = clampZoom(to, g.fit, g.pixelRatio);
  return { zoom, offset: clampOffset(zoomAround(state.offset, state.zoom, zoom, focal), zoom, g.image, g.box) };
}

export const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
export const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

// One touch gesture on the picture: a drag pans, two touches pinch. It holds the picture's view and the geometry, and gives the next view for each move.
// A finger added or lifted starts the gesture again from the view as it is. The component keeps one and calls `configure` after each render.
export class Gesture {
  view: View = { zoom: 1, offset: { x: 0, y: 0 } };
  private geometry: Geometry | null = null;
  private start: { touches: number; view: View; dist: number; mid: Point; drag: Point } | null = null;

  private sink: ((view: View) => void) | null = null;

  bind(geometry: Geometry | null, sink: (view: View) => void) { this.geometry = geometry; this.sink = sink; }
  set(view: View) { this.view = view; }
  end() { this.start = null; }
  // True while a pan or pinch has begun (after the first move); the Stage keeps the responder only then.
  get active(): boolean { return this.start !== null; }

  // `touches` are the touch points now, measured from the top-left corner of the picture area; `drag` the move of the gesture since it began. The next view goes to the sink; it is also returned (null when there is none yet).
  move(touches: readonly Point[], drag: Point): View | null {
    const next = this.next(touches, drag);
    if (next) this.sink?.(next);
    return next;
  }

  private next(touches: readonly Point[], drag: Point): View | null {
    const g = this.geometry;
    const first = touches[0];
    if (!g || !first) return null;
    const second = touches[1];
    const count = second ? 2 : 1;
    const mid = second ? midpoint(first, second) : first;
    const s = this.start;
    if (!s || s.touches !== count) {
      this.start = { touches: count, view: this.view, dist: second ? distance(first, second) : 0, mid, drag };
      return null;
    }
    if (second) {
      const zoom = clampZoom(s.view.zoom * (distance(first, second) / (s.dist || 1)), g.fit, g.pixelRatio);
      // The image point under the fingers when they came down stays under them: the zoom is about that point, measured from the box centre.
      const focal = { x: s.mid.x - g.box.width / 2, y: s.mid.y - g.box.height / 2 };
      const base = zoomAround(s.view.offset, s.view.zoom, zoom, focal);
      return { zoom, offset: clampOffset({ x: base.x + mid.x - s.mid.x, y: base.y + mid.y - s.mid.y }, zoom, g.image, g.box) };
    }
    return { zoom: this.view.zoom, offset: clampOffset({ x: s.view.offset.x + drag.x - s.drag.x, y: s.view.offset.y + drag.y - s.drag.y }, this.view.zoom, g.image, g.box) };
  }
}

// The position of the next or previous image among `count`, or null at the end of the list (the buttons then stay off).
export function neighbor(position: number, dir: 1 | -1, count: number): number | null {
  const next = position + dir;
  return next >= 0 && next < count ? next : null;
}

// The images the viewer moves over: the `asset` ones only (a `link` image has no bytes to show). Returns their indexes in body order.
export const viewable = (images: readonly { kind: "asset" | "link" }[]): number[] => images.flatMap((img, i) => (img.kind === "asset" ? [i] : []));

// The image the viewer shows for the wanted index: the same index while it is still an `asset` image of the list, else null.
export const shownImage = (wanted: number | null, images: readonly { index: number; kind: "asset" | "link" }[]): number | null =>
  wanted !== null && images.some((img) => img.index === wanted && img.kind === "asset") ? wanted : null;

// What a key does in the viewer: `{ close: true }` for Escape, `{ move: -1 | 1 }` for the arrows, null for any other key.
// A key that does something is stopped by the caller: Escape must close the viewer only, so the review sheet under it stays open.
export function viewerKey(key: string): { close: true } | { move: -1 | 1 } | null {
  if (key === "Escape") return { close: true };
  if (key === "ArrowLeft") return { move: -1 };
  if (key === "ArrowRight") return { move: 1 };
  return null;
}

// The thumbnails that load: only a thumbnail that was seen, or the one open in the viewer. `seen` has the indexes the strip reported visible.
export const shouldLoad = (index: number, seen: ReadonlySet<number>, open: number | null): boolean => seen.has(index) || open === index;

// The safe-area inset of the viewer bars, in px. `inset` is the system inset of the edge (0 when the host gives none); the bar keeps its own padding `base` on top of it.
// A bad inset (negative, NaN) counts as 0, so a bar never loses its own padding.
export const barPadding = (base: number, inset: number): number => base + (Number.isFinite(inset) && inset > 0 ? inset : 0);

// The same sum for the web, where the inset comes from CSS: `calc(env(safe-area-inset-top) + 12px)`.
export const barPaddingCss = (base: number, edge: "top" | "bottom" | "left" | "right"): string => ["calc(env(safe-area-inset-", edge, ", 0px) + ", base, "px)"].join("");
