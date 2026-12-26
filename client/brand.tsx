// Deep Space Blue three-peak brand components for the Paseo board and sidebar.
import { Icon } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { apmSidebarIcon, BRAND_TOKENS, LOCKUP_DARK, LOCKUP_LIGHT, TILE_DARK, TILE_LIGHT } from "./brand-svg";
import { useT } from "./i18n";
import { useUi } from "./kit";
import { isDarkSurface } from "./tint";

export { apmSidebarIcon, BRAND_TOKENS };

// Compact square brand mark for the board toolbar (renders identically on web, Electron, iOS and Android via host Icon).
export function ApmBrandMark({ size = 28 }: { size?: number }) {
  const { base } = useUi();
  const t = useT();
  const icon = isDarkSurface(base.surface0) ? TILE_DARK : TILE_LIGHT;
  return (
    <View accessibilityRole="image" accessibilityLabel={t("shell.brand.mark")} style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Icon icon={icon} size={size} />
    </View>
  );
}

// Horizontal APM lockup for Onboarding (>= 140 px recommended width). Clipped tightly to the 638:160 aspect ratio
// while letting Paseo's square Icon renderer draw the SVG cleanly on every platform.
export function ApmLockup({ width = 168 }: { width?: number }) {
  const { base } = useUi();
  const t = useT();
  const icon = isDarkSurface(base.surface0) ? LOCKUP_DARK : LOCKUP_LIGHT;
  const height = Math.round((width * 160) / 638);
  return (
    <View accessibilityRole="image" accessibilityLabel={t("shell.brand.lockup")}
      style={{ width, height, overflow: "hidden", alignItems: "center", justifyContent: "center" }}>
      <Icon icon={icon} size={width} />
    </View>
  );
}
