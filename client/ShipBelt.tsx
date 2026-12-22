// The bottom horizontal SHIP conveyor belt for the Agents tab (docs/design.md section 10):
// an independently scrollable belt showing a windowed slice of recent confirmed merges in
// newest-first merge order (Slot 0 on the left, older flowing right) as sealed kraft crates.
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Animated, Text, View } from "react-native";
import {
  FACTORY, SHIP_OVERFLOW_W, shipAnimates, shipBeltWidth, shipBeltWindow, shipCrateSettleTargets, shipCrateSize, shipLabel, shipSlotX,
  type Geometry, type ShipItem,
} from "./agents-line";
import { MONO, Press, TABULAR, useUi } from "./kit";
import { exitMs, FEELS, reduced, springTo, useAnimatedValue } from "./motion";

const F = FACTORY;
const SLAT = 10;
const SHIP_ENTER_DELAY_MS = 100;
// A belt crate whose lane hands it off enters after the lane's crate has wrapped (`snap`), dropped (`flow`, the slowest drop:
// a crate that ships from more than one row up) and faded out (the exit of `glide`).
const SHIP_HANDOFF_MS = FEELS.snap.ms + FEELS.flow.ms + exitMs("glide");

/* eslint-disable apm/no-style-literal -- the drawn factory scene (belt slats, sealed kraft crates): sized to the drawing, not to the UI scale */

export function ShipBelt({
  g, ships, tread, freshShips, handoff, first, backward, onShip,
}: {
  // `handoff`: the issues whose lane wraps and drops its crate, so their belt crate enters after it.
  g: Geometry; ships: readonly ShipItem[]; tread: Animated.Value; freshShips: ReadonlySet<number>; handoff: ReadonlySet<number>;
  first: boolean; backward: boolean; onShip(item: ShipItem): void;
}) {
  const { reduceMotion } = useUi();
  const [viewW, setViewW] = useState(0);
  const { shown, overflow } = shipBeltWindow(ships);
  const beltW = shipBeltWidth(shown.length, overflow, g.compact);
  const trackW = Math.max(beltW, viewW);
  const landAtOnce = !shipAnimates({ first, backward, reduceMotion }) || reduced("translate", reduceMotion);
  const slat = tread.interpolate({ inputRange: [0, 1], outputRange: [0, SLAT] });
  const delayMs = ships.some((s) => freshShips.has(s.pr) && s.issue != null && handoff.has(s.issue)) ? SHIP_HANDOFF_MS : freshShips.size > 0 ? SHIP_ENTER_DELAY_MS : 0;
  const size = shipCrateSize(g.compact);
  const crateTop = Math.max(2, Math.round((g.binH - 2 - size.h) / 2));

  return (
    <View
      style={{ height: g.binH, paddingTop: 2, overflow: "hidden" }}
      onLayout={(e) => setViewW(e.nativeEvent.layout.width)}
    >
      <ScrollView horizontal style={{ flex: 1 }} showsHorizontalScrollIndicator={false}>
        <View style={{ width: trackW, height: g.binH - 2, backgroundColor: F.belt, overflow: "hidden" }}>
          <Animated.View
            pointerEvents="none"
            style={{
              position: "absolute", left: -SLAT, top: 0, bottom: 0, width: trackW + SLAT * 2,
              flexDirection: "row", transform: [{ translateX: slat }],
            }}
          >
            {Array.from({ length: Math.ceil((trackW + SLAT * 2) / SLAT) }, (_, n) => (
              <View key={n} style={{ width: 2, marginRight: SLAT - 2, height: "100%", backgroundColor: F.tread, opacity: 0.7 }} />
            ))}
          </Animated.View>
          {shown.map((ship, i) => (
            <ShipCrate
              key={ship.pr}
              ship={ship}
              slotX={shipSlotX(i, g.compact)}
              top={crateTop}
              size={size}
              compact={g.compact}
              isFresh={freshShips.has(ship.pr)}
              delayMs={delayMs}
              landAtOnce={landAtOnce}
              onShip={onShip}
            />
          ))}
          {overflow > 0 ? (
            <View
              accessibilityLabel={`${overflow} earlier merged pull requests`}
              style={{
                position: "absolute", left: shipSlotX(shown.length, g.compact), top: Math.round((g.binH - 2 - 24) / 2),
                width: SHIP_OVERFLOW_W, height: 24, borderRadius: 12, backgroundColor: F.plate,
                borderWidth: 1, borderColor: F.edge, alignItems: "center", justifyContent: "center",
              }}
            >
              <Text numberOfLines={1} style={{ fontSize: 10, fontWeight: "700", color: F.muted, fontFamily: MONO, fontVariant: TABULAR }}>
                +{overflow} earlier
              </Text>
            </View>
          ) : null}
        </View>
      </ScrollView>
    </View>
  );
}

function ShipCrate({
  ship, slotX, top, size, compact, isFresh, delayMs, landAtOnce, onShip,
}: {
  ship: ShipItem; slotX: number; top: number; size: { w: number; h: number }; compact: boolean;
  isFresh: boolean; delayMs: number; landAtOnce: boolean; onShip(item: ShipItem): void;
}) {
  const { reduceMotion } = useUi();
  const noScale = reduced("scale", reduceMotion);
  const x = useAnimatedValue(isFresh && !landAtOnce ? -size.w : slotX);
  const opacity = useAnimatedValue(isFresh && !landAtOnce ? 0 : 1);
  const sealScale = useAnimatedValue(isFresh && !landAtOnce && !noScale ? 0.4 : 1);

  useEffect(() => {
    const target = shipCrateSettleTargets(slotX);
    if (landAtOnce) {
      x.setValue(target.x);
      opacity.setValue(target.opacity);
      sealScale.setValue(target.sealScale);
      return;
    }
    const run = () => {
      springTo(x, target.x, "glide");
      springTo(opacity, target.opacity, "glide");
      if (noScale) sealScale.setValue(target.sealScale);
      else springTo(sealScale, target.sealScale, "pop");
    };
    const timer = delayMs > 0 ? setTimeout(run, delayMs) : null;
    if (!timer) run();
    return () => {
      if (timer) clearTimeout(timer);
      x.stopAnimation();
      opacity.stopAnimation();
      sealScale.stopAnimation();
    };
  }, [slotX, delayMs, landAtOnce, noScale, x, opacity, sealScale]);

  const box = (
    <View
      style={{
        width: size.w, height: size.h, borderRadius: 3, backgroundColor: F.merge,
        borderWidth: 2, borderColor: F.mergeEdge, alignItems: "center", justifyContent: "center", gap: 1,
      }}
    >
      <View
        pointerEvents="none"
        style={{
          position: "absolute", left: 2, right: 2, top: 2, bottom: 2,
          borderWidth: 1, borderColor: F.mergeEdge, borderRadius: 1, opacity: 0.6,
        }}
      />
      <Text
        numberOfLines={1}
        style={{
          fontSize: compact ? 10 : 11, lineHeight: compact ? 12 : 13, fontWeight: "900",
          color: F.crateInk, fontFamily: MONO, fontVariant: TABULAR,
        }}
      >
        {ship.issue != null ? `#${ship.issue}` : `PR ${ship.pr}`}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: 2, borderRadius: 2, backgroundColor: F.sticker }}>
        {compact ? null : <Icon name="GitPullRequest" size={8} color={F.crateInk} />}
        <Text numberOfLines={1} style={{ fontSize: compact ? 8 : 9, lineHeight: compact ? 10 : 11, fontWeight: "700", color: F.crateInk, fontFamily: MONO, fontVariant: TABULAR }}>
          {ship.issue != null ? `PR ${ship.pr}` : "Merged"}
        </Text>
      </View>
      <Animated.View
        pointerEvents="none"
        style={{
          position: "absolute", right: -5, top: -5, width: 16, height: 16, borderRadius: 8,
          backgroundColor: F.belt, borderWidth: 1.5, borderColor: F.merge,
          alignItems: "center", justifyContent: "center", transform: [{ scale: sealScale }],
        }}
      >
        <Icon name="Check" size={9} color={F.merge} />
      </Animated.View>
    </View>
  );

  const label = shipLabel(ship.issue, ship.pr);
  return (
    <Animated.View style={{ position: "absolute", left: 0, top, opacity, transform: [{ translateX: x }] }}>
      {ship.issue != null ? (
        <Press
          accessibilityRole="button"
          accessibilityLabel={`${label}. Open`}
          title={`#${ship.issue} ${ship.title}`}
          onPress={() => onShip(ship)}
          hover={false}
        >
          {box}
        </Press>
      ) : (
        <View accessibilityLabel={label}>{box}</View>
      )}
    </Animated.View>
  );
}

/* eslint-enable apm/no-style-literal */
