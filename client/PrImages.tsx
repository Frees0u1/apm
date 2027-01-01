// The images of the PR body in the review sheet, in the groups of the body (docs/design/pr-images-grouping.md §3): a table
// of the body shows as rows of cells under its column labels, and the other images as a wrap of thumbnails under their
// section label. An `asset` image opens in the viewer; a `link` image opens on GitHub. A thumbnail loads its bytes only
// while it is on screen (the gallery reads them, usePrImages.ts).
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Image, ScrollView, Text, View, type LayoutChangeEvent } from "react-native";
import { imageName } from "./ImageViewer";
import { useT } from "./i18n";
import { InlineError, open, Press, Skeleton, useUi } from "./kit";
import { describeImage, groupLabel, imageGroups, type ImageGroup } from "./pr-image-groups";
import { optical, radius, space, type } from "./tokens";
import { useVisible } from "./useVisible";
import { FAILURE_TEXT, type Gallery, type PrImage } from "./usePrImages";

const THUMB_W = 112;
const THUMB_H = 84;
// A table cell: the height of its image box, its smallest width and, at wide width, its largest width.
const BOX_H = { compact: 176, wide: 200 };
const CELL_MIN_W = 140;
const CELL_MAX_W = 320;

type Size = { width: number; height: number };
type Shared = { gallery: Gallery; onOpen(index: number): void; count: number; positions: Map<number, number> };

export function PrImages({ gallery, onOpen }: { gallery: Gallery; onOpen(index: number): void }) {
  const t = useT();
  const count = gallery.images.length;
  const groups = useMemo(() => imageGroups(gallery.images), [gallery.images]);
  const positions = useMemo(() => new Map(gallery.images.map((img, i) => [img.index, i + 1])), [gallery.images]);
  const [width, setWidth] = useState(0);
  const shared: Shared = { gallery, onOpen, count, positions };
  return (
    <View accessibilityLabel={t("review.images.count", { count })} onLayout={(e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width)} style={{ gap: space[4] }}>
      {groups.map((g) => <Group key={g.id} group={g} width={width} shared={shared} />)}
    </View>
  );
}

function Group({ group, width, shared }: { group: ImageGroup<PrImage>; width: number; shared: Shared }) {
  const { c } = useUi();
  const t = useT();
  const label = groupLabel(group, t);
  return (
    <View style={{ gap: space[2] }}>
      {label ? <Text numberOfLines={2} style={{ ...type.body, fontWeight: "600", color: c.foreground }}>{label}</Text> : null}
      {group.kind === "loose" ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: space[2] }}>
          {group.images.map((img) => <Item key={img.index} img={img} group={label} shared={shared} />)}
        </View>
      ) : <Table group={group} label={label} width={width} shared={shared} />}
    </View>
  );
}

// One block per row. The cells share the width at the same size; when they would be narrower than CELL_MIN_W, the whole
// table scrolls sideways as one block, so the rows stay aligned.
function Table({ group, label, width, shared }: { group: Extract<ImageGroup<PrImage>, { kind: "table" }>; label: string | null; width: number; shared: Shared }) {
  const { c, compact } = useUi();
  const n = group.columns.length;
  const gap = compact ? space[2] : space[3];
  const fit = (width - gap * (n - 1)) / n;
  const cellW = Math.max(CELL_MIN_W, compact ? fit : Math.min(CELL_MAX_W, fit));
  const box = { width: cellW, height: compact ? BOX_H.compact : BOX_H.wide };
  const rows = (
    <View style={{ gap: space[2] }}>
      {group.rows.map((row, r) => (
        <View key={r} style={{ gap: space[1] }}>
          {row.label ? <Text numberOfLines={1} style={{ ...type.meta, fontWeight: "500", color: c.foreground, maxWidth: width || undefined }}>{row.label}</Text> : null}
          <View style={{ flexDirection: "row", alignItems: "flex-start", gap }}>
            {row.cells.map((cell, k) => <Cell key={k} images={cell} column={group.columns[k]!.label} box={box} group={label} shared={shared} />)}
          </View>
        </View>
      ))}
    </View>
  );
  if (!width) return null;
  return fit < CELL_MIN_W ? <ScrollView horizontal showsHorizontalScrollIndicator>{rows}</ScrollView> : rows;
}

function Cell({ images, column, box, group, shared }: { images: PrImage[]; column: string | null; box: Size; group: string | null; shared: Shared }) {
  const { c } = useUi();
  const t = useT();
  return (
    <View style={{ width: box.width, gap: space[1] }}>
      {column ? <Text numberOfLines={1} style={{ ...type.caption, fontWeight: "600", color: c.foregroundMuted }}>{column}</Text> : null}
      {images.length ? images.map((img) => <Item key={img.index} img={img} box={box} group={group} shared={shared} />) : (
        <View style={{ ...box, borderRadius: radius.card, borderWidth: 1, borderStyle: "dashed", borderColor: c.border, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ ...type.meta, color: c.foregroundMuted }}>{t("review.images.noImage")}</Text>
        </View>
      )}
    </View>
  );
}

function Item({ img, box, group, shared }: { img: PrImage; box?: Size; group: string | null; shared: Shared }) {
  const t = useT();
  const position = shared.positions.get(img.index) ?? img.index + 1;
  const name = imageName({ ...img, caption: describeImage(img, img.cell ? group : null) }, position, shared.count, t);
  return img.kind === "link"
    ? <LinkImage img={img} name={name} />
    : <Thumb img={img} name={name} position={position} box={box} gallery={shared.gallery} onOpen={shared.onOpen} />;
}

function LinkImage({ img, name }: { img: PrImage; name: string }) {
  const { c, touch } = useUi();
  const t = useT();
  return (
    <Press accessibilityRole="link" accessibilityLabel={t("review.images.linkA11y", { name })} hover={false} onPress={() => open(img.url)}
      style={{ minHeight: touch ? 44 : 32, maxWidth: 240, flexDirection: "row", alignItems: "center", gap: space[1] + optical, paddingHorizontal: space[2], borderRadius: radius.control, borderWidth: 1, borderColor: c.border }}>
      <Icon name="ExternalLink" size={14} color={c.foregroundMuted} />
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, color: c.foregroundMuted, textDecorationLine: "underline" }}>{img.caption.trim() || t("review.images.linkFallback")}</Text>
    </Press>
  );
}

// A thumbnail of a loose group (112 × 84, cover fit), or the image box of a table cell (`box`, contain fit: the whole image shows).
function Thumb({ img, name, position, box, gallery, onOpen }: { img: PrImage; name: string; position: number; box?: Size; gallery: Gallery; onOpen(index: number): void }) {
  const { c } = useUi();
  const t = useT();
  const [ref, visible] = useVisible();
  const { see } = gallery;
  useEffect(() => { if (visible) see(img.index); }, [visible, see, img.index]);
  const state = gallery.load(img.index);
  const size = box ?? { width: THUMB_W, height: THUMB_H };
  const frame = { ...size, borderRadius: radius.card, overflow: "hidden", borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 } as const;
  if (state.kind === "error") {
    return (
      <View ref={ref as never} style={{ ...frame, width: box ? box.width : 220, height: undefined, minHeight: size.height, padding: space[2] }}>
        <InlineError text={t(FAILURE_TEXT[state.reason])} onRetry={() => gallery.retry(img.index)} retryLabel={t("review.images.retryA11y", { n: position })} />
      </View>
    );
  }
  return (
    <View ref={ref as never} style={frame}>
      {state.kind === "ready" ? (
        <Press accessibilityRole="button" accessibilityLabel={name} hover={false} dim={false} onPress={() => onOpen(img.index)} style={{ flex: 1 }}>
          <Image accessible={false} source={{ uri: state.uri }} resizeMode={box ? "contain" : "cover"} style={{ flex: 1 }} />
        </Press>
      ) : <Skeleton h={size.height} r={0} />}
    </View>
  );
}
