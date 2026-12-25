// The agent as a robot (docs/design.md 10.3), the one drawing every robot and avatar site uses. It fits a box `h` px tall
// (`robotBox` in client/robot-geometry.ts): an antenna with a lamp, a rounded head in the agent's provider color (the same for every role),
// a dark visor with two eyes, and a body at 75 % opacity. Its state (`robotMode`: running, idle, asking or paused, a quota
// wait) sets a still look and its loops (`ROBOT_MOTION` in client/motion-tokens.ts): running lights the lamp success with a
// glow and bobs; idle has a dark lamp and blinks; asking lights the lamp warning, makes the eyes warning, draws a dashed ring
// in warning, pulses the lamp and turns the ring; paused dims the robot with half-closed eyes and a dark lamp and has no
// loop. An asking robot does not dim. The loops read the board's shared clocks (`useRobotClock`), shifted by `phase` (0..1);
// reduce motion draws only the still look. The box, and so a press target around it, stays still. The state colors come
// from the kit theme (`useUi().c`), so the robot draws on the factory floor and on host cards and sheets. `badge` adds the
// role icon on a disc at the drawing's bottom-right corner (`robotBadge`), cut out of `cut` (default the theme's surface0).
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Animated, View } from "react-native";
import { PROVIDER_COLOR, ROLE_ICON, type AgentProvider, type AgentRole, type AgentStatus } from "../shared/agents";
import { useUi } from "./kit";
import { blinkCurve, bobCurve, pulseCurve, robotLoops, robotMode, ROBOT_MOTION, spinCurve, useRobotClock } from "./motion";
import { BADGE, EYES, ROBOT, ROBOT_INK, robotBadge, robotBox, VISOR } from "./robot-geometry";

type RobotProps = {
  provider: AgentProvider; role: AgentRole; state: AgentStatus; paused?: boolean; h: number; phase?: number; badge?: boolean; cut?: string;
};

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
  // A shape in drawing units: x, y, width, height and corner radius.
  const at = (x: number, y: number, w: number, hh: number, r = 0) => ({ position: "absolute" as const, left: x * u, top: y * u, width: w * u, height: hh * u, borderRadius: r * u });
  // An eye open to `eyeOpen` of its height keeps its bottom edge: the lid comes down from the top.
  const eyeH = EYES.d * look.eyeOpen;
  const { ring } = ROBOT;
  const ringD = 2 * ring.r + ring.stroke;
  const b = badge ? robotBadge(h) : null;
  const disc = b ? b.d + 2 * BADGE.cut : 0;
  return (
    <View style={{ width: box.w, height: h, opacity: look.opacity }}>
      <Animated.View style={[{ position: "absolute", left: 0, top: box.top, width: box.w, height: ROBOT.h * u }, motion.bob]}>
        <View style={{ ...at(19, 2, 2, 7), backgroundColor: fill }} />
        <Animated.View style={[{ ...at(17, 0, 6, 6, 3), backgroundColor: lamp, boxShadow: look.glow ? `0 0 ${6 * u}px ${lamp}` : undefined }, motion.pulse]} />
        <View style={{ ...at(4, 9, 32, 22, 7), backgroundColor: fill }} />
        <View style={{ ...at(VISOR.x, VISOR.y, VISOR.w, VISOR.h, 4), backgroundColor: ROBOT_INK.visor }} />
        {EYES.x.map((x) => (
          <Animated.View key={x} style={[{ ...at(x, EYES.y + EYES.d - eyeH, EYES.d, eyeH, Math.min(EYES.d, eyeH) / 2), backgroundColor: eye }, motion.blink]} />
        ))}
        <View style={{ ...at(11, 33, 18, 9, 3), backgroundColor: fill, opacity: 0.75 }} />
        {look.ring ? (
          <Animated.View pointerEvents="none" style={[{ ...at(ring.cx - ringD / 2, ring.cy - ringD / 2, ringD, ringD, ringD / 2), borderWidth: Math.max(1, ring.stroke * u), borderStyle: "dashed", borderColor: c.statusWarning }, motion.spin]} />
        ) : null}
        {b ? (
          <View pointerEvents="none" style={{ position: "absolute", left: b.x - disc / 2, top: b.y - disc / 2, width: disc, height: disc, borderRadius: disc / 2, borderWidth: BADGE.cut, borderColor: cut ?? c.surface0,
            backgroundColor: fill, alignItems: "center", justifyContent: "center" }}>
            <Icon name={ROLE_ICON[role]} size={b.icon} color={ROBOT_INK.icon} />
          </View>
        ) : null}
      </Animated.View>
    </View>
  );
}
