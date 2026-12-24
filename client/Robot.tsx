// The agent as a robot (docs/design.md 10.3), the one drawing every robot and avatar site uses. It fits a box `h` px tall
// (`robotBox` in client/robot.ts): an antenna whose lamp says its state (lit success while it runs, warning while it asks,
// dark while idle), a rounded head in the agent's provider and role color, a dark visor with two light eyes, and a body at
// 75 % opacity. While the agent asks, the eyes take the warning color and a dashed ring in it surrounds the robot. The
// state colors come from the kit theme (`useUi().c`), so the robot draws on the factory floor and on host cards and sheets.
// While it runs, the drawing bobs with the cycle shifted by `phase` (null: it stands still); the box, and so a press
// target around it, stays still. `paused` (a quota wait) dims it to 55 % and stops the bob; an asking robot does not dim.
// `badge` adds the role icon on a disc at the drawing's bottom-right corner (`robotBadge`), cut out of `cut` (default the
// theme's surface0).
import { Icon } from "@getpaseo/plugin/client/ui";
import { Animated, View } from "react-native";
import { AGENT_COLORS, ROLE_ICON, type AgentProvider, type AgentRole, type AgentStatus } from "../shared/agents";
import { useUi } from "./kit";
import { useBob } from "./motion";
// With its extension: on a case-insensitive file system `./robot` could also find this file.
import { BADGE, ROBOT, ROBOT_INK, robotBadge, robotBox, VISOR } from "./robot.ts";

export type RobotProps = {
  provider: AgentProvider; role: AgentRole; state: AgentStatus; paused?: boolean; h: number; phase?: number | null; badge?: boolean; cut?: string;
};

export function Robot({ provider, role, state, paused = false, h, phase = null, badge = false, cut }: RobotProps) {
  const { c, reduceMotion } = useUi();
  const box = robotBox(h);
  const bob = useBob(!paused && phase !== null && state === "running", box.bob, phase ?? 0, reduceMotion);
  const u = box.u;
  const fill = AGENT_COLORS[provider][role];
  const asks = state === "attention";
  const lamp = { running: c.statusSuccess, attention: c.statusWarning, idle: ROBOT_INK.off }[state];
  const eye = asks ? c.statusWarning : ROBOT_INK.eye;
  // A shape in drawing units: x, y, width, height and corner radius.
  const at = (x: number, y: number, w: number, hh: number, r = 0) => ({ position: "absolute" as const, left: x * u, top: y * u, width: w * u, height: hh * u, borderRadius: r * u });
  const { ring } = ROBOT;
  const ringD = 2 * ring.r + ring.stroke;
  const b = badge ? robotBadge(h) : null;
  const disc = b ? b.d + 2 * BADGE.cut : 0;
  return (
    <View style={{ width: box.w, height: h, opacity: paused && !asks ? 0.55 : 1 }}>
      <Animated.View style={[{ position: "absolute", left: 0, top: box.top, width: box.w, height: ROBOT.h * u }, bob]}>
        <View style={{ ...at(19, 2, 2, 7), backgroundColor: fill }} />
        <View style={{ ...at(17, 0, 6, 6, 3), backgroundColor: lamp, boxShadow: state !== "idle" ? `0 0 ${6 * u}px ${lamp}` : undefined }} />
        <View style={{ ...at(4, 9, 32, 22, 7), backgroundColor: fill }} />
        <View style={{ ...at(VISOR.x, VISOR.y, VISOR.w, VISOR.h, 4), backgroundColor: ROBOT_INK.visor }} />
        <View style={{ ...at(12.6, 17.1, 4.8, 4.8, 2.4), backgroundColor: eye }} />
        <View style={{ ...at(22.6, 17.1, 4.8, 4.8, 2.4), backgroundColor: eye }} />
        <View style={{ ...at(11, 33, 18, 9, 3), backgroundColor: fill, opacity: 0.75 }} />
        {asks ? <View pointerEvents="none" style={{ ...at(ring.cx - ringD / 2, ring.cy - ringD / 2, ringD, ringD, ringD / 2), borderWidth: Math.max(1, ring.stroke * u), borderStyle: "dashed", borderColor: c.statusWarning }} /> : null}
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
