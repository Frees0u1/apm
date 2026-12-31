// Pure part of the PR image viewer (ImageViewer.tsx): zoom and pan arithmetic, the move between images, and the key map. No React, so node tests cover it.
// A zoom is the shown size divided by the natural size, both in CSS pixels. Fit is the zoom that shows the whole image; 100% shows one image pixel for each screen pixel.

export type Size = { width: number; height: number };
export type Point = { x: number; y: number };

// The most the viewer zooms past the larger of Fit and 100%.
export const MAX_ZOOM_FACTOR = 8;
// One press of zoom in or zoom out.
export const ZOOM_STEP = 1.5;

const positive = (n: number) => Number.isFinite(n) && n > 0;

// The zoom that shows the whole image in the box. An image or box with no size gives 1.
export function fitZoom(box: Size, image: Size): number {
  if (!positive(box.width) || !positive(box.height) || !positive(image.width) || !positive(image.height)) return 1;
  return Math.min(box.width / image.width, box.height / image.height);
}

// The zoom at which one image pixel covers one screen pixel (a screen with a pixel ratio of 2 shows the image at half its CSS size).
export const actualZoom = (pixelRatio: number): number => (positive(pixelRatio) ? 1 / pixelRatio : 1);

export const minZoom = (fit: number): number => fit;
export const maxZoom = (fit: number, pixelRatio: number): number => Math.max(fit, actualZoom(pixelRatio)) * MAX_ZOOM_FACTOR;
export const clampZoom = (zoom: number, fit: number, pixelRatio: number): number => Math.min(maxZoom(fit, pixelRatio), Math.max(minZoom(fit), zoom));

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

// The zoom and offset after zoom `to` around `focal`, clamped. One place for the buttons (focal at the centre) and for pinch.
export type Geometry = { fit: number; pixelRatio: number; image: Size; box: Size };
export function zoomTo(state: { zoom: number; offset: Point }, to: number, focal: Point, g: Geometry): { zoom: number; offset: Point } {
  const zoom = clampZoom(to, g.fit, g.pixelRatio);
  return { zoom, offset: clampOffset(zoomAround(state.offset, state.zoom, zoom, focal), zoom, g.image, g.box) };
}

export const distance = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
export const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

// The position of the next or previous image among `count`, or null at the end of the list (the buttons then stay off).
export function neighbor(position: number, dir: 1 | -1, count: number): number | null {
  const next = position + dir;
  return next >= 0 && next < count ? next : null;
}

// The images the viewer moves over: the `asset` ones only (a `link` image has no bytes to show). Returns their indexes in body order.
export const viewable = (images: readonly { kind: "asset" | "link" }[]): number[] => images.flatMap((img, i) => (img.kind === "asset" ? [i] : []));

export type ViewerAction = "close" | "previous" | "next";
// Escape closes the viewer only: `handled` tells the caller to stop the key, so the review sheet under it stays open.
export function viewerKey(key: string): { action: ViewerAction; handled: true } | null {
  // The actions are identifiers, not text for the user.
  if (key === "Escape") return { action: "close", handled: true }; // eslint-disable-line apm/no-ui-literal -- an action name
  if (key === "ArrowLeft") return { action: "previous", handled: true }; // eslint-disable-line apm/no-ui-literal -- an action name
  if (key === "ArrowRight") return { action: "next", handled: true }; // eslint-disable-line apm/no-ui-literal -- an action name
  return null;
}

// The thumbnails that load: only a thumbnail that was seen, or the one open in the viewer. `seen` has the indexes the strip reported visible.
export const shouldLoad = (index: number, seen: ReadonlySet<number>, open: number | null): boolean => seen.has(index) || open === index;
