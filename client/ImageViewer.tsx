// The viewer of the PR images (docs/board.md "PR images in the review sheet"): a full-screen layer over the review sheet.
// It starts at Fit. Desktop: arrow keys move, Escape closes the viewer only. Phone: pinch zooms and a drag pans (PanResponder).
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { Animated, Image, Modal as RNModal, PanResponder, Platform, PixelRatio, Text, View, type LayoutChangeEvent } from "react-native";
import { useT, type Translate } from "./i18n";
import { actualZoom, barPadding, barPaddingCss, fitZoom, Gesture, neighbor, stepZoom, viewable, viewerKey, zoomTo, type Size, type View as ViewState } from "./image-viewer";
import { InlineError, Press, Spinner, UiContext, useUi } from "./kit";
import { reduced, springTo, useAnimatedValue } from "./motion";
import { describeImage, groupLabel, groupOf, imageGroups } from "./pr-image-groups";
import { radius, space, type } from "./tokens";
import { useLatest } from "./useLatest";
import { FAILURE_TEXT, type Gallery, type PrImage } from "./usePrImages";

const BACKDROP = "#000"; // opaque: the sheet under the viewer must not show through the picture
const GLASS = "rgba(255,255,255,0.14)";
const GLASS_ON = "rgba(255,255,255,0.3)";
const WHITE = "#fff";
const WHITE_MUTED = "rgba(255,255,255,0.72)";

// The name of image `n` of `count`: its caption, or its place when it has none. Unique in the strip, so focus finds a thumbnail again.
export const imageName = (img: PrImage, position: number, count: number, t: Translate): string =>
  img.caption.trim() ? t("review.images.named", { n: position, count, caption: img.caption.trim() }) : t("review.images.unnamed", { n: position, count });

const webDoc = (globalThis as {
  document?: { addEventListener(type: "keydown", fn: (e: { key: string; preventDefault(): void; stopPropagation(): void; stopImmediatePropagation(): void }) => void, capture?: boolean): void; removeEventListener(type: "keydown", fn: never, capture?: boolean): void };
}).document;

export function ImageViewer({ gallery }: { gallery: Gallery }) {
  const inherited = useUi();
  const ui = useMemo(() => (inherited.c === inherited.base ? inherited : { ...inherited, c: inherited.base }), [inherited]);
  const t = useT();
  const { open, images, setOpen } = gallery;
  const groups = useMemo(() => imageGroups(images), [images]);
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
      if ("close" in hit) latest.current.setOpen(null);
      else moveRef.current(hit.move);
    };
    webDoc.addEventListener("keydown", onKey, true);
    return () => webDoc.removeEventListener("keydown", onKey as never, true);
  }, [open, latest, moveRef]);
  if (open === null || position < 0) return null;
  const img = images.find((i) => i.index === open)!;
  const group = groupOf(groups, open);
  return (
    <RNModal transparent visible animationType={ui.reduceMotion ? "none" : "fade"} onRequestClose={close}>
      <UiContext.Provider value={ui}>
        <Viewer key={open} gallery={gallery} img={img} group={group ? groupLabel(group, t) : null} position={position} count={order.length} onMove={move} onClose={close} />
      </UiContext.Provider>
    </RNModal>
  );
}

// The top bar: line 1 names the image (the column in bold and the row for a table image, else the caption or its place),
// line 2 gives its group label and its position.
function Viewer(p: { gallery: Gallery; img: PrImage; group: string | null; position: number; count: number; onMove(dir: 1 | -1): void; onClose(): void }) {
  const t = useT();
  const { c, reduceMotion } = useUi();
  const { gallery, img, group } = p;
  const state = gallery.load(img.index);
  const name = imageName({ ...img, caption: describeImage(img, group) }, p.position + 1, p.count, t);
  const at = { n: p.position + 1, count: p.count };
  const title = img.cell && (img.column || img.row) ? (
    <>
      {img.column ? <Text style={{ fontWeight: "700" }}>{img.column}</Text> : null}
      {img.column && img.row ? <Text style={{ color: WHITE_MUTED, fontWeight: type.body.fontWeight }}>{" · "}</Text> : null}
      {img.row ? <Text style={{ fontWeight: type.body.fontWeight }}>{img.row}</Text> : null}
    </>
  ) : img.caption.trim() || t("review.images.unnamed", at);
  return (
    <View accessibilityViewIsModal style={{ flex: 1, backgroundColor: BACKDROP }}>
      <View style={{ flex: 1 }}>
        {state.kind === "ready" ? <Stage uri={state.uri} name={name} onMove={p.onMove} position={p.position} count={p.count} reduceMotion={reduceMotion} />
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
          <Text numberOfLines={1} style={{ fontSize: type.title.fontSize, fontWeight: type.title.fontWeight, color: WHITE }}>{title}</Text>
          <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, color: WHITE_MUTED }}>{group ? t("review.viewer.groupPosition", { ...at, group }) : t("review.viewer.position", at)}</Text>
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

// Native has no safe-area API in the host. On iOS a transparent Modal draws under the status bar, so the bars add an estimate of the top and bottom insets.
// On Android the Modal starts below the status bar already: no inset. Known limit: the estimate has no left or right inset (landscape with a notch).
const NATIVE_INSET = { top: Platform.OS === "ios" ? 47 : 0, bottom: Platform.OS === "ios" ? 20 : 0 };

// Both bars sit inside the safe area (all four edges on the web) and above the Stage (zIndex, elevation), so nothing covers a button.
function Bar({ position, children }: { position: "top" | "bottom"; children: React.ReactNode }) {
  const web = Platform.OS === "web";
  const pad = web ? barPaddingCss(space[3], position) : barPadding(space[3], NATIVE_INSET[position]);
  const sides = web ? { paddingLeft: barPaddingCss(space[3], "left"), paddingRight: barPaddingCss(space[3], "right") } : null;
  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, [position]: 0, zIndex: 10, elevation: 10, flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: position === "top" ? "flex-start" : "center", gap: space[2],
      padding: space[3], ...sides, [position === "top" ? "paddingTop" : "paddingBottom"]: pad } as object}>
      {children}
    </View>
  );
}

function Glass(p: { icon?: string; text?: string; label: string; onPress(): void; disabled?: boolean; on?: boolean }) {
  return (
    <Press accessibilityRole="button" accessibilityLabel={p.label} accessibilityState={{ selected: p.on }} disabled={p.disabled} hover={false} onPress={p.onPress}
      style={{ minWidth: 44, minHeight: 44, height: 44, flexShrink: 0, paddingHorizontal: p.text ? space[3] : 0, borderRadius: radius.control, alignItems: "center", justifyContent: "center", backgroundColor: p.on ? GLASS_ON : GLASS }}>
      {p.icon ? <Icon name={p.icon} size={18} color={WHITE} /> : <Text style={{ fontSize: type.body.fontSize, fontWeight: "600", color: WHITE }}>{p.text}</Text>}
    </Press>
  );
}

// The picture with its zoom and pan. It is laid out at its natural size and moved by transform, so a zoom needs no new layout.
function Stage(p: { uri: string; name: string; onMove(dir: 1 | -1): void; position: number; count: number; reduceMotion: boolean }) {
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
  const [zoom, setZoom] = useState(1);
  const [gesture] = useState(() => new Gesture());
  const geometry = box && natural ? { fit, pixelRatio, image: natural, box } : null;
  // Sets the picture to `next`. `animate` springs (buttons); a drag sets it at once, and reduce motion never springs.
  const apply = (next: ViewState, animate: boolean) => {
    gesture.set(next);
    setZoom(next.zoom);
    const spring = animate && !reduced("scale", p.reduceMotion);
    for (const [v, to] of [[scale, next.zoom], [tx, next.offset.x], [ty, next.offset.y]] as const) {
      if (spring) springTo(v, to, "snap"); else { v.stopAnimation(); v.setValue(to); }
    }
  };
  const applyRef = useLatest(apply);
  // The gesture drives the picture through the newest `apply` and geometry.
  useLayoutEffect(() => {
    gesture.bind(box && natural ? { fit, pixelRatio, image: natural, box } : null, (next) => applyRef.current(next, false));
  }, [gesture, box, natural, fit, pixelRatio, applyRef]);
  // The image starts at Fit, and a new box (a rotated phone, a resized window) goes back to Fit.
  useEffect(() => {
    if (box && natural) applyRef.current({ zoom: fit, offset: { x: 0, y: 0 } }, false);
  }, [box, natural, fit, applyRef]);

  const to = (z: number) => { if (geometry) apply(zoomTo(gesture.view, z, { x: 0, y: 0 }, geometry), true); };
  const [responder] = useState(() => PanResponder.create({
    // A plain tap is never claimed: the Stage takes the touch only when it moves (a pan or a pinch), so the buttons, which are siblings of the Stage, always get their taps.
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: () => gesture.end(), // a gesture left over from a lost touch-end must not keep `active` true
    onPanResponderTerminationRequest: () => !gesture.active,
    onPanResponderRelease: () => gesture.end(),
    onPanResponderTerminate: () => gesture.end(),
    onPanResponderMove: (e, g) => { gesture.move(e.nativeEvent.touches.map((x) => ({ x: x.locationX, y: x.locationY })), { x: g.dx, y: g.dy }); },
  }));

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
        <Glass icon="ZoomOut" label={t("review.viewer.zoomOut")} disabled={!ready || near(zoom, fit)} onPress={() => to(stepZoom(zoom, -1, fit, pixelRatio))} />
        <Glass text={t("review.viewer.fit")} label={t("review.viewer.fitA11y")} on={!!ready && near(zoom, fit)} disabled={!ready} onPress={() => to(fit)} />
        <Glass text="100%" label={t("review.viewer.actualA11y")} on={!!ready && near(zoom, actual)} disabled={!ready} onPress={() => to(actual)} />
        <Glass icon="ZoomIn" label={t("review.viewer.zoomIn")} disabled={!ready} onPress={() => to(stepZoom(zoom, 1, fit, pixelRatio))} />
        <Step dir={1} position={p.position} count={p.count} onMove={p.onMove} />
      </Bar>
    </View>
  );
}
