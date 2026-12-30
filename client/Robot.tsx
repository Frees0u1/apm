// The agent as a robot (docs/design.md 10.3), the one drawing every robot and avatar site uses. It fits a box `h` px tall
// (`robotBox` in client/robot-geometry.ts): an antenna with a bulb that carries the provider mark, a rounded head in the
// agent's provider color (the same for every role), a dark visor with two eyes, and a body at 75 % opacity. Its state
// (`robotMode`: running, idle, asking or paused, a quota wait) sets a still look and its loops (`ROBOT_MOTION` in
// client/motion-tokens.ts): running lights the bulb success with a glow and bobs; idle has a dark bulb and blinks; asking
// lights the bulb warning, makes the eyes warning, draws a dashed ring in warning, pulses the bulb with its mark as one
// unit and turns the ring; paused dims the robot with half-closed eyes and a dark bulb and has no motion. An asking robot
// does not dim. The loops read the board's shared clocks (`useRobotClock`), shifted by `phase` (0..1); reduce motion draws
// only the still look. The box, and so a press target around it, stays still. The state colors come from the kit theme
// (`useUi().c`), so the robot draws on the factory floor and on host cards and sheets. At 32 px and more the bulb shows
// the official vendor mark in one color (white on a lit bulb, `ROBOT_INK.markOff` on an off bulb; `other` keeps the round
// lamp). Below 32 px the robot keeps the round lamp and shows the provider in a badge at the drawing's bottom-right corner
// (`robotBadge`), cut out of `cut` (default the theme's surface0); there it shows no role badge. `badge` adds the role icon
// on a disc at the same corner at 32 px and more.
import { Icon } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useState } from "react";
import { Animated, View } from "react-native";
import { PROVIDER_COLOR, ROLE_ICON, type AgentProvider, type AgentRole, type AgentStatus } from "../shared/agents";
import { useUi } from "./kit";
import { blinkCurve, bobCurve, pulseCurve, robotLoops, robotMode, ROBOT_MOTION, spinCurve, useAnimatedValue, useRobotClock } from "./motion";
import { BADGE, BULB, BULB_MIN_H, EYES, ROBOT, ROBOT_INK, robotBadge, robotBox, VISOR } from "./robot-geometry";
import { vendorIcon, vendorMark, type Vendor } from "./vendor-icons";

type RobotProps = {
  provider: AgentProvider; role: AgentRole; state: AgentStatus; paused?: boolean; h: number; phase?: number; badge?: boolean; cut?: string;
};

// A shape in drawing units: x, y, width, height and corner radius.
const makeAt = (u: number) => (x: number, y: number, w: number, hh: number, r = 0) => ({ position: "absolute" as const, left: x * u, top: y * u, width: w * u, height: hh * u, borderRadius: r * u });

// A state change crosses the bulb color in about 200 ms and changes no shape. Reduce motion shows the new color at once.
function useBulbCross(lamp: string, tone: string, reduceMotion: boolean) {
  const [cross, setCross] = useState({ cur: lamp, prev: null as string | null, curTone: tone, prevTone: null as string | null });
  if (cross.cur !== lamp) setCross({ cur: lamp, prev: reduceMotion ? null : cross.cur, curTone: tone, prevTone: reduceMotion ? null : cross.curTone });
  const fade = useAnimatedValue(1);
  useLayoutEffect(() => {
    if (!cross.prev) return;
    fade.setValue(0);
    const anim = Animated.timing(fade, { toValue: 1, duration: 200, useNativeDriver: false });
    anim.start(({ finished }) => {
      if (finished) setCross((s) => ({ ...s, prev: null, prevTone: null }));
    });
    return () => fade.stopAnimation();
  }, [cross, fade]);
  return { cross, fade };
}

function BulbUnit({ u, ink, mark, glow }: { u: number; ink: string; mark: { svg: string } | null; glow: boolean }) {
  const bulbD = 2 * BULB.r;
  const markLeft = BULB.cx - BULB.mark / 2;
  const markTop = BULB.cy - BULB.mark / 2;
  return (
    <>
      <View style={{ ...makeAt(u)(BULB.cx - BULB.r, BULB.cy - BULB.r, bulbD, bulbD, BULB.r), backgroundColor: ink, boxShadow: glow ? `0 0 ${6 * u}px ${ink}` : undefined }} />
      {mark ? (
        <View style={{ position: "absolute", left: markLeft * u, top: markTop * u, width: BULB.mark * u, height: BULB.mark * u, alignItems: "center", justifyContent: "center" }}>
          <Icon icon={mark} size={BULB.mark * u} />
        </View>
      ) : null}
    </>
  );
}

function BulbAntenna({ u, boxW, boxH, fill, cross, prevMark, curMark, glow, pulse, fade }: {
  u: number; boxW: number; boxH: number; fill: string; cross: { cur: string; prev: string | null };
  prevMark: { svg: string } | null; curMark: { svg: string } | null; glow: boolean; pulse: object | null; fade: object;
}) {
  return (
    <>
      <View style={{ ...makeAt(u)(BULB.stem.x, BULB.stem.y, BULB.stem.w, BULB.stem.h), backgroundColor: fill }} />
      <Animated.View style={[{ position: "absolute", left: 0, top: 0, width: boxW, height: boxH }, pulse]}>
        {cross.prev ? <BulbUnit u={u} ink={cross.prev} mark={prevMark} glow={glow} /> : null}
        <Animated.View style={{ position: "absolute", left: 0, top: 0, width: boxW, height: boxH, opacity: cross.prev ? fade as never : 1 }}>
          <BulbUnit u={u} ink={cross.cur} mark={curMark} glow={glow} />
        </Animated.View>
      </Animated.View>
    </>
  );
}

function RoundAntenna({ u, fill, lamp, glow, pulse }: { u: number; fill: string; lamp: string; glow: boolean; pulse: object | null }) {
  return (
    <>
      <View style={{ ...makeAt(u)(19, 2, 2, 7), backgroundColor: fill }} />
      <Animated.View style={[{ ...makeAt(u)(17, 0, 6, 6, 3), backgroundColor: lamp, boxShadow: glow ? `0 0 ${6 * u}px ${lamp}` : undefined }, pulse]} />
    </>
  );
}

function AvatarBadge({ h, cut, fill, showProv, provIcon, role }: {
  h: number; cut: string; fill: string; showProv: boolean; provIcon: { svg: string } | null; role: AgentRole;
}) {
  const b = robotBadge(h);
  const disc = b.d + 2 * BADGE.cut;
  return (
    <View pointerEvents="none" style={{ position: "absolute", left: b.x - disc / 2, top: b.y - disc / 2, width: disc, height: disc, borderRadius: disc / 2, borderWidth: BADGE.cut, borderColor: cut,
      backgroundColor: showProv ? ROBOT_INK.icon : fill, alignItems: "center", justifyContent: "center" }}>
      {showProv && provIcon ? <Icon icon={provIcon} size={b.icon} /> : <Icon name={ROLE_ICON[role]} size={b.icon} color={ROBOT_INK.icon} />}
    </View>
  );
}

export function Robot({ provider, role, state, paused = false, h, phase = 0, badge = false, cut }: RobotProps) {
  const { c, reduceMotion } = useUi();
  const box = robotBox(h);
  const mode = robotMode(state, paused);
  const look = ROBOT_MOTION[mode].still;
  const loops = robotLoops(mode, reduceMotion);
  const bobT = useRobotClock("bob", loops.includes("bob"));
  const blinkT = useRobotClock("blink", loops.includes("blink"));
  const pulseT = useRobotClock("pulse", loops.includes("pulse"));
  const spinT = useRobotClock("spin", loops.includes("spin"));
  const motion = useMemo(() => ({
    bob: loops.includes("bob") ? { transform: [{ translateY: bobT.interpolate(bobCurve(box.bob, phase)) }] } : null,
    blink: loops.includes("blink") ? { transform: [{ scaleY: blinkT.interpolate(blinkCurve(phase)) }] } : null,
    pulse: loops.includes("pulse") ? { opacity: pulseT.interpolate(pulseCurve(phase)) } : null,
    spin: loops.includes("spin") ? { transform: [{ rotate: spinT.interpolate(spinCurve(phase)) }] } : null,
  }), [loops, box.bob, phase, bobT, blinkT, pulseT, spinT]);
  const u = box.u;
  const fill = PROVIDER_COLOR[provider];
  const lamp = { success: c.statusSuccess, warning: c.statusWarning, off: ROBOT_INK.off }[look.lamp];
  const eye = look.eyeInk === "warning" ? c.statusWarning : ROBOT_INK.eye;
  const showBulb = h >= BULB_MIN_H && provider !== "other";
  const markInk = look.lamp !== "off" ? ROBOT_INK.icon : ROBOT_INK.markOff;
  const curMark = showBulb ? vendorMark(provider as Vendor, markInk) : null;
  const provIcon = showBulb ? null : vendorIcon(provider as Vendor, false);
  const showProv = provIcon !== null;
  const showRole = badge && !showProv;
  const showBadge = showProv || showRole;
  const { cross, fade } = useBulbCross(lamp, look.lamp, reduceMotion);
  const prevMark = cross.prevTone !== null && showBulb ? vendorMark(provider as Vendor, cross.prevTone !== "off" ? ROBOT_INK.icon : ROBOT_INK.markOff) : null;
  // An eye open to `eyeOpen` of its height keeps its bottom edge: the lid comes down from the top.
  const eyeH = EYES.d * look.eyeOpen;
  const { ring } = ROBOT;
  const ringD = 2 * ring.r + ring.stroke;
  return (
    <View style={{ width: box.w, height: h, opacity: look.opacity }}>
      <Animated.View style={[{ position: "absolute", left: 0, top: box.top, width: box.w, height: ROBOT.h * u }, motion.bob]}>
        {showBulb ? (
          <BulbAntenna u={u} boxW={box.w} boxH={ROBOT.h * u} fill={fill} cross={cross} prevMark={prevMark} curMark={curMark} glow={look.glow} pulse={motion.pulse} fade={fade} />
        ) : (
          <RoundAntenna u={u} fill={fill} lamp={lamp} glow={look.glow} pulse={motion.pulse} />
        )}
        <View style={{ ...makeAt(u)(4, 9, 32, 22, 7), backgroundColor: fill }} />
        <View style={{ ...makeAt(u)(VISOR.x, VISOR.y, VISOR.w, VISOR.h, 4), backgroundColor: ROBOT_INK.visor }} />
        {EYES.x.map((x) => (
          <Animated.View key={x} style={[{ ...makeAt(u)(x, EYES.y + EYES.d - eyeH, EYES.d, eyeH, Math.min(EYES.d, eyeH) / 2), backgroundColor: eye }, motion.blink]} />
        ))}
        <View style={{ ...makeAt(u)(11, 33, 18, 9, 3), backgroundColor: fill, opacity: 0.75 }} />
        {look.ring ? (
          <Animated.View pointerEvents="none" style={[{ ...makeAt(u)(ring.cx - ringD / 2, ring.cy - ringD / 2, ringD, ringD, ringD / 2), borderWidth: Math.max(1, ring.stroke * u), borderStyle: "dashed", borderColor: c.statusWarning }, motion.spin]} />
        ) : null}
        {showBadge ? (
          <AvatarBadge h={h} cut={cut ?? c.surface0} fill={fill} showProv={showProv} provIcon={provIcon} role={role} />
        ) : null}
      </Animated.View>
    </View>
  );
}
