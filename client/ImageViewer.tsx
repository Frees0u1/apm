// The viewer of the PR images (docs/board.md "PR images in the review sheet"): a full-screen layer over the review sheet.
// It starts at Fit. Desktop: arrow keys move, Escape closes the viewer only. Phone: pinch zooms and a drag pans (PanResponder).
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Animated, Image, Modal as RNModal, PanResponder, Platform, PixelRatio, Text, View, type GestureResponderEvent, type LayoutChangeEvent } from "react-native";
import { useT, type Translate } from "./i18n";
import { actualZoom, clampOffset, clampZoom, distance, fitZoom, midpoint, neighbor, stepZoom, viewable, viewerKey, zoomAround, zoomTo, type Point, type Size } from "./image-viewer";
import { InlineError, Press, Spinner, UiContext, useUi } from "./kit";
import { reduced, springTo, useAnimatedValue } from "./motion";
import { radius, space, type } from "./tokens";
import { useLatest } from "./useLatest";
import { FAILURE_TEXT, type Gallery, type PrImage } from "./usePrImages";

const BACKDROP = "#000"; // opaque: the sheet under the viewer must not show through the picture
const GLASS = "rgba(255,255,255,0.14)";
const GLASS_ON = "rgba(255,255,255,0.3)";
const WHITE = "#fff";

// The name of image `n` of `count`: its caption, or its place when it has none. Unique in the strip, so focus finds a thumbnail again.
export const imageName = (img: PrImage, position: number, count: number, t: Translate): string =>
  img.caption.trim() ? t("review.images.named", { n: position, count, caption: img.caption.trim() }) : t("review.images.unnamed", { n: position, count });

const webDoc = (globalThis as {
  document?: { addEventListener(type: "keydown", fn: (e: { key: string; preventDefault(): void; stopPropagation(): void; stopImmediatePropagation(): void }) => void, capture?: boolean): void; removeEventListener(type: "keydown", fn: never, capture?: boolean): void };
}).document;

export function ImageViewer({ gallery }: { gallery: Gallery }) {
  const inherited = useUi();
  const ui = useMemo(() => (inherited.c === inherited.base ? inherited : { ...inherited, c: inherited.base }), [inherited]);
  const { open, images, setOpen } = gallery;
  const order = viewable(images);
  const position = open === null ? -1 : order.indexOf(open);
  const latest = useLatest({ order, position, setOpen, open });
  const close = () => setOpen(null);
  const move = (dir: 1 | -1) => {
    const next = neighbor(latest.current.position, dir, latest.current.order.length);
    if (next !== null) setOpen(latest.current.order[next]!);
  };
  const moveRef = useLatest(move);
  // On the web the keys go to the viewer first and stop there: Escape must not also close the review sheet under it.
  useEffect(() => {
    if (open === null || Platform.OS !== "web" || !webDoc) return;
    const onKey = (e: { key: string; preventDefault(): void; stopPropagation(): void; stopImmediatePropagation(): void }) => {
      const hit = viewerKey(e.key);
      if (!hit) return;
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      if (hit.action === "close") latest.current.setOpen(null);
      else moveRef.current(hit.action === "next" ? 1 : -1);
    };
    webDoc.addEventListener("keydown", onKey, true);
    return () => webDoc.removeEventListener("keydown", onKey as never, true);
  }, [open, latest, moveRef]);
  if (open === null || position < 0) return null;
  const img = images.find((i) => i.index === open)!;
  return (
    <RNModal transparent visible animationType={ui.reduceMotion ? "none" : "fade"} onRequestClose={close}>
      <UiContext.Provider value={ui}>
        <Viewer key={open} gallery={gallery} img={img} position={position} count={order.length} onMove={move} onClose={close} />
      </UiContext.Provider>
    </RNModal>
  );
}

function Viewer(p: { gallery: Gallery; img: PrImage; position: number; count: number; onMove(dir: 1 | -1): void; onClose(): void }) {
  const t = useT();
  const { c, reduceMotion, touch } = useUi();
  const { gallery, img } = p;
  const state = gallery.load(img.index);
  const { see } = gallery;
  useEffect(() => { see(img.index); }, [see, img.index]);
  const name = imageName(img, p.position + 1, p.count, t);
  return (
    <View accessibilityViewIsModal style={{ flex: 1, backgroundColor: BACKDROP }}>
      <View accessibilityRole="image" accessibilityLabel={name} style={{ flex: 1 }}>
        {state.kind === "ready" ? <Stage uri={state.uri} name={name} onMove={p.onMove} position={p.position} count={p.count} reduceMotion={reduceMotion} touch={touch} />
          : (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space[6] }}>
              {state.kind === "error" ? (
                <View style={{ maxWidth: 360, backgroundColor: c.surface0, borderRadius: radius.card, padding: space[4] }}>
                  <InlineError text={t(FAILURE_TEXT[state.reason])} onRetry={() => gallery.retry(img.index)} retryLabel={t("review.images.retryA11y", { n: p.position + 1 })} />
                </View>
              ) : <Spinner size="large" color={WHITE} />}
              <Bar position="bottom"><Step dir={-1} {...p} /><Step dir={1} {...p} /></Bar>
            </View>
          )}
      </View>
      <Bar position="top">
        <View style={{ flex: 1, minWidth: 0, paddingLeft: space[2] }}>
          <Text numberOfLines={1} style={{ fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, color: WHITE }}>{img.caption.trim() || t("review.images.unnamed", { n: p.position + 1, count: p.count })}</Text>
          <Text style={{ fontSize: type.meta.fontSize, color: "rgba(255,255,255,0.72)" }}>{t("review.viewer.position", { n: p.position + 1, count: p.count })}</Text>
        </View>
        <Glass icon="X" label={t("review.viewer.close")} onPress={p.onClose} />
      </Bar>
    </View>
  );
}

function Step({ dir, position, count, onMove }: { dir: 1 | -1; position: number; count: number; onMove(dir: 1 | -1): void }) {
  const t = useT();
  const to = neighbor(position, dir, count);
  return <Glass icon={dir === 1 ? "ChevronRight" : "ChevronLeft"} label={t(dir === 1 ? "review.viewer.next" : "review.viewer.previous")} disabled={to === null} onPress={() => onMove(dir)} />;
}

function Bar({ position, children }: { position: "top" | "bottom"; children: React.ReactNode }) {
  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, [position]: 0, flexDirection: "row", alignItems: "center", justifyContent: position === "top" ? "flex-start" : "center", gap: space[2], padding: space[3] }}>
      {children}
    </View>
  );
}

function Glass(p: { icon?: string; text?: string; label: string; onPress(): void; disabled?: boolean; on?: boolean }) {
  return (
    <Press accessibilityRole="button" accessibilityLabel={p.label} accessibilityState={{ selected: p.on }} disabled={p.disabled} hover={false} onPress={p.onPress} hitSlop={2}
      style={{ minWidth: 44, height: 44, paddingHorizontal: p.text ? space[3] : 0, borderRadius: radius.control, alignItems: "center", justifyContent: "center", backgroundColor: p.on ? GLASS_ON : GLASS }}>
      {p.icon ? <Icon name={p.icon} size={18} color={WHITE} /> : <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: WHITE }}>{p.text}</Text>}
    </Press>
  );
}

type View2 = { zoom: number; offset: Point };

// The picture with its zoom and pan. It is laid out at its natural size and moved by transform, so a zoom needs no new layout.
function Stage(p: { uri: string; name: string; onMove(dir: 1 | -1): void; position: number; count: number; reduceMotion: boolean; touch: boolean }) {
  const t = useT();
  const [box, setBox] = useState<Size | null>(null);
  const [natural, setNatural] = useState<Size | null>(null);
  const pixelRatio = PixelRatio.get();
  // The natural size of the picture, read once from its bytes.
  const { uri } = p;
  useEffect(() => {
    let live = true;
    Image.getSize(uri, (width, height) => { if (live && width > 0 && height > 0) setNatural({ width, height }); }, () => undefined);
    return () => { live = false; };
  }, [uri]);
  // Fit never shows the picture larger than 100%: a small picture stays sharp.
  const fit = box && natural ? Math.min(fitZoom(box, natural), actualZoom(pixelRatio)) : 1;
  const scale = useAnimatedValue(1), tx = useAnimatedValue(0), ty = useAnimatedValue(0);
  const view = useRef<View2>({ zoom: 1, offset: { x: 0, y: 0 } });
  const [zoom, setZoom] = useState(1);
  const geo = useLatest({ box, natural, fit, pixelRatio, reduceMotion: p.reduceMotion });
  // Sets the picture to `next`. `animate` springs (buttons); a drag sets it at once, and reduce motion never springs.
  const apply = (next: View2, animate: boolean) => {
    view.current = next;
    setZoom(next.zoom);
    const spring = animate && !reduced("scale", geo.current.reduceMotion);
    for (const [v, to] of [[scale, next.zoom], [tx, next.offset.x], [ty, next.offset.y]] as const) {
      if (spring) springTo(v, to, "snap"); else { v.stopAnimation(); v.setValue(to); }
    }
  };
  const applyRef = useLatest(apply);
  // The image starts at Fit, and a new box (a rotated phone, a resized window) goes back to Fit.
  useEffect(() => {
    if (box && natural) applyRef.current({ zoom: fit, offset: { x: 0, y: 0 } }, false);
  }, [box, natural, fit, applyRef]);

  const to = (z: number, animate = true) => {
    const g = geo.current;
    if (!g.box || !g.natural) return;
    applyRef.current(zoomTo(view.current, z, { x: 0, y: 0 }, { fit: g.fit, pixelRatio: g.pixelRatio, image: g.natural, box: g.box }), animate);
  };
  const gesture = useRef<{ n: number; offset: Point; zoom: number; dist: number; mid: Point; dx: number; dy: number } | null>(null);
  const responder = useMemo(() => {
    const touchesOf = (e: GestureResponderEvent) => e.nativeEvent.touches.map((x) => ({ x: x.pageX, y: x.pageY }));
    // The handlers read the refs when a touch moves, never while rendering.
    // eslint-disable-next-line react-hooks/refs -- PanResponder handlers run on touch events only
    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderRelease: () => { gesture.current = null; },
      onPanResponderTerminate: () => { gesture.current = null; },
      onPanResponderMove: (e, g) => {
        const { box: b, natural: n, fit: f, pixelRatio: pr } = geo.current;
        if (!b || !n) return;
        const pts = touchesOf(e);
        if (!pts.length) return;
        const two = pts.length >= 2;
        const cur = gesture.current;
        const mid = two ? midpoint(pts[0]!, pts[1]!) : pts[0]!;
        // A finger added or lifted starts the gesture again from the picture as it is.
        if (!cur || cur.n !== (two ? 2 : 1)) {
          gesture.current = { n: two ? 2 : 1, offset: view.current.offset, zoom: view.current.zoom, dist: two ? distance(pts[0]!, pts[1]!) : 0, mid, dx: g.dx, dy: g.dy };
          return;
        }
        if (two) {
          const z = clampZoom(cur.zoom * (distance(pts[0]!, pts[1]!) / (cur.dist || 1)), f, pr);
          const base = zoomAround(cur.offset, cur.zoom, z, { x: 0, y: 0 });
          applyRef.current({ zoom: z, offset: clampOffset({ x: base.x + mid.x - cur.mid.x, y: base.y + mid.y - cur.mid.y }, z, n, b) }, false);
        } else {
          applyRef.current({ zoom: view.current.zoom, offset: clampOffset({ x: cur.offset.x + g.dx - cur.dx, y: cur.offset.y + g.dy - cur.dy }, view.current.zoom, n, b) }, false);
        }
      },
    });
  }, [geo, applyRef]);

  const ready = box && natural;
  const actual = actualZoom(pixelRatio);
  const near = (a: number, b: number) => Math.abs(a - b) < 0.005;
  return (
    <View style={{ flex: 1 }}>
      <View {...responder.panHandlers} onLayout={(e: LayoutChangeEvent) => setBox({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })}
        style={{ flex: 1, overflow: "hidden", cursor: "grab" } as object}>
        {ready ? (
          <Animated.View pointerEvents="none" style={{ position: "absolute", left: (box.width - natural.width) / 2, top: (box.height - natural.height) / 2, width: natural.width, height: natural.height, transform: [{ translateX: tx }, { translateY: ty }, { scale }] }}>
            <Image accessibilityLabel={p.name} source={{ uri: p.uri }} resizeMode="stretch" style={{ width: natural.width, height: natural.height }} />
          </Animated.View>
        ) : null}
      </View>
      <Bar position="bottom">
        <Step dir={-1} position={p.position} count={p.count} onMove={p.onMove} />
        <Glass icon="ZoomOut" label={t("review.viewer.zoomOut")} disabled={!ready || near(zoom, fit)} onPress={() => to(stepZoom(view.current.zoom, -1, fit, pixelRatio))} />
        <Glass text={t("review.viewer.fit")} label={t("review.viewer.fitA11y")} on={!!ready && near(zoom, fit)} disabled={!ready} onPress={() => to(fit)} />
        <Glass text="100%" label={t("review.viewer.actualA11y")} on={!!ready && near(zoom, actual)} disabled={!ready} onPress={() => to(actual)} />
        <Glass icon="ZoomIn" label={t("review.viewer.zoomIn")} disabled={!ready} onPress={() => to(stepZoom(view.current.zoom, 1, fit, pixelRatio))} />
        <Step dir={1} position={p.position} count={p.count} onMove={p.onMove} />
      </Bar>
    </View>
  );
}
