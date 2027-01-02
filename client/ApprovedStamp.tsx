// The Approved stamp (docs/design.md 2.3.2a): a large, tilted seal behind a row or a sheet, with a small "by <login>" line. It
// draws from host tokens (client/approved-stamp.ts stampColor), takes no pointer events and is hidden from screen readers: the
// row or sheet carries the accessible label (stampLabel). With `animate` it lands on `pop` (scale from 1.4 and a turn from
// -18° to the resting tilt); with reduced motion it fades in with no scale or rotate.
import { useEffect } from "react";
import { Animated, Text, View } from "react-native";
import { stampBy, stampColor, type Stamp } from "./approved-stamp";
import { useT } from "./i18n";
import { useUi } from "./kit";
import { reduced, springTo, useAnimatedValue } from "./motion";
import { radius, space, type } from "./tokens";

export const STAMP_TILT = -8; // degrees at rest

// The stamp and the one text that names the approver for a screen reader; put it first in a relatively positioned, clipped
// container, so the content draws over it.
export function StampLayer({ stamp, label, animate }: { stamp: Stamp; label: string; animate?: boolean }) {
  return (
    <>
      <ApprovedStamp stamp={stamp} animate={animate} />
      {label ? <Text style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", opacity: 0 }}>{label}</Text> : null}
    </>
  );
}

export function ApprovedStamp({ stamp, animate = false }: { stamp: Stamp; animate?: boolean }) {
  const { c, reduceMotion } = useUi();
  const t = useT();
  const progress = useAnimatedValue(animate ? 0 : 1);
  useEffect(() => {
    if (!animate) return;
    if (reduced("scale", reduceMotion)) springTo(progress, 1, "glide");
    else springTo(progress, 1, "pop");
  }, [animate, reduceMotion, progress]);
  const color = stampColor(c);
  const by = stampBy(stamp, t);
  const still = reduced("scale", reduceMotion);
  const style = {
    opacity: progress.interpolate({ inputRange: [0, 1], outputRange: [0, 1], extrapolate: "clamp" }),
    transform: still
      ? [{ rotate: `${STAMP_TILT}deg` }]
      : [{ rotate: progress.interpolate({ inputRange: [0, 1], outputRange: [`${STAMP_TILT - 10}deg`, `${STAMP_TILT}deg`] }) }, { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [1.4, 1] }) }],
  };
  return (
    <View aria-hidden pointerEvents="none" importantForAccessibility="no-hide-descendants" accessibilityElementsHidden
      style={{ position: "absolute", top: 0, bottom: 0, right: space[7], justifyContent: "center", alignItems: "center" }}>
      <Animated.View style={[{ alignItems: "center", paddingHorizontal: space[3], paddingVertical: space[1], borderWidth: 3, borderColor: color, borderRadius: radius.control }, style]}>
        <Text numberOfLines={1} style={{ fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: "800", letterSpacing: 3, color, textTransform: "uppercase" }}>{t("review.stamp.word")}</Text>
        {by ? <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, fontWeight: "700", letterSpacing: 1, color }}>{by}</Text> : null}
      </Animated.View>
    </View>
  );
}
