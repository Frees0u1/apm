// The thumbnails of the PR body's images in the review sheet, in body order. An `asset` image opens in the viewer; a `link` image
// opens on GitHub. A thumbnail loads its bytes only while it is on screen (the gallery reads them, usePrImages.ts).
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect } from "react";
import { Image, Text, View } from "react-native";
import { imageName } from "./ImageViewer";
import { useT } from "./i18n";
import { InlineError, open, Press, Skeleton, useUi } from "./kit";
import { optical, radius, space, type } from "./tokens";
import { useVisible } from "./useVisible";
import { FAILURE_TEXT, type Gallery, type PrImage } from "./usePrImages";

const THUMB_W = 112;
const THUMB_H = 84;

export function PrImages({ gallery, onOpen }: { gallery: Gallery; onOpen(index: number): void }) {
  const t = useT();
  const count = gallery.images.length;
  return (
    <View accessibilityLabel={t("review.images.count", { count })} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: space[2] }}>
      {gallery.images.map((img, i) => img.kind === "link"
        ? <LinkImage key={img.index} img={img} name={imageName(img, i + 1, count, t)} />
        : <Thumb key={img.index} img={img} name={imageName(img, i + 1, count, t)} position={i + 1} gallery={gallery} onOpen={onOpen} />)}
    </View>
  );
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

function Thumb({ img, name, position, gallery, onOpen }: { img: PrImage; name: string; position: number; gallery: Gallery; onOpen(index: number): void }) {
  const { c } = useUi();
  const t = useT();
  const [ref, visible] = useVisible();
  const { see } = gallery;
  useEffect(() => { if (visible) see(img.index); }, [visible, see, img.index]);
  const state = gallery.load(img.index);
  const frame = { width: THUMB_W, height: THUMB_H, borderRadius: radius.card, overflow: "hidden", borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 } as const;
  if (state.kind === "error") {
    return (
      <View ref={ref as never} style={{ ...frame, width: 220, height: undefined, minHeight: THUMB_H, padding: space[2] }}>
        <InlineError text={t(FAILURE_TEXT[state.reason])} onRetry={() => gallery.retry(img.index)} retryLabel={t("review.images.retryA11y", { n: position })} />
      </View>
    );
  }
  return (
    <View ref={ref as never} style={frame}>
      {state.kind === "ready" ? (
        <Press accessibilityRole="button" accessibilityLabel={name} hover={false} dim={false} onPress={() => onOpen(img.index)} style={{ width: THUMB_W, height: THUMB_H }}>
          <Image accessible={false} source={{ uri: state.uri }} resizeMode="cover" style={{ width: THUMB_W, height: THUMB_H }} />
        </Press>
      ) : <Skeleton h={THUMB_H} r={0} />}
    </View>
  );
}
