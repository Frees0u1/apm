import { copyText, Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { ago, engineHeader, type EngineStatus } from "../shared/contracts";
import { isMachinePreflight } from "../shared/machine.mjs";
import { useT } from "./i18n";
import { useBoardTimeZone } from "./language";
import { Banner, Btn, IconButton, MONO, useUi } from "./kit";
import { useNow } from "./useNow";
import { optical, radius, space, type } from "./tokens";

export interface BannerAct {
  act(key: string, fn: () => Promise<unknown>, ok?: string): void;
}
// The writes of the banners (Create supervisor, Bind chat) go through `writes`: off while the status feed is kept data, and
// checked again at press time (client/act.ts useLockedAct). Copy is no write and stays on `a`.
type BannerWrites = { locked: boolean; stillLocked(): boolean; act(key: string, fn: () => Promise<unknown>, ok?: string): unknown };

// Banners above the columns: the engine's error and every failed preflight check (prose fix + optional copyable command).
export function EngineBanners({ data, a, writes, repo, onCreateSupervisor, onBindClaim }: { data: EngineStatus | null; a: BannerAct; writes: BannerWrites; repo?: string; onCreateSupervisor?: () => Promise<unknown>; onBindClaim?: () => Promise<unknown> }) {
  const { c, compact } = useUi();
  const t = useT();
  const now = useNow(1000);
  const timeZone = useBoardTimeZone();
  if (!data) return null;
  const h = engineHeader(data, now, t, timeZone);
  // Machine-level preflight warnings live on the Machine page: keep repository-scoped
  // preflight banners, supervisor banners, and engine error banners on the repository APM tab.
  const failed = (data.panel?.preflight?.failed ?? []).filter((f) => !isMachinePreflight(f.id));
  const stale = data.panel?.supervisor?.stale ?? null;
  const healthError = data.panel?.health?.error ?? null;
  const briefError = healthError
    ? healthError.split("; ").filter((part) => part.startsWith("supervisor brief ")).at(-1) ?? null
    : null;
  let staleText: string | null = null;
  if (stale) {
    const oldest = ago(stale.oldestAt, now, t);
    staleText = briefError
      ? t("engine.banner.staleBriefsError", { pending: stale.pending, oldest, error: briefError })
      : t("engine.banner.staleBriefs", { pending: stale.pending, oldest });
  }
  return (
    <>
      {h.state === "error" ? <Banner text={h.line} /> : null}
      {staleText ? (
        <View accessibilityRole="alert" style={{ borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.card, paddingHorizontal: space[3], paddingVertical: space[2], gap: space[2] }}>
          <View style={{ flexDirection: "row", gap: space[2], alignItems: "flex-start" }}>
            <View style={{ paddingTop: optical }}>
              <Icon name="TriangleAlert" size={16} color={c.statusWarning} />
            </View>
            <Text style={{ flex: 1, fontSize: type.body.fontSize, color: c.foreground }}>{staleText}</Text>
          </View>
        </View>
      ) : null}
      {data.panel?.supervisor?.needsAuthorization && repo && onCreateSupervisor ? (
        <View accessibilityRole="alert" style={{ borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.card, paddingHorizontal: space[3], paddingVertical: space[2], gap: space[2], flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center" }}>
          <View style={{ flexDirection: "row", gap: space[2], alignItems: "center", flex: compact ? undefined : 1 }}>
            <Icon name="TriangleAlert" size={16} color={c.statusWarning} />
            <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{t("engine.banner.noAutopilotRights")}</Text>
          </View>
          <Btn kind="accent" label={t("engine.banner.createSupervisor")} a11y={t("engine.banner.createSupervisorA11y")} disabled={writes.locked} onPress={() => { if (!writes.stillLocked()) void writes.act("create-supervisor", onCreateSupervisor); }} />
        </View>
      ) : null}
      {data.panel?.supervisorMode === "autopilot" && data.panel.supervisor?.claim && !data.panel.supervisor.claim.bound && repo && onBindClaim ? (
        <View accessibilityRole="alert" style={{ borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.card, paddingHorizontal: space[3], paddingVertical: space[2], gap: space[2], flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center" }}>
          <View style={{ flexDirection: "row", gap: space[2], alignItems: "center", flex: compact ? undefined : 1 }}>
            <Icon name="TriangleAlert" size={16} color={c.statusWarning} />
            <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{t("engine.banner.claimNoAutopilot")}</Text>
          </View>
          <Btn kind="accent" label={t("engine.banner.bindChat")} a11y={t("engine.banner.bindChatA11y")} disabled={writes.locked} onPress={() => { if (!writes.stillLocked()) void writes.act("bind-claim", onBindClaim); }} />
        </View>
      ) : null}
      {failed.map((f) => {
        const command = f.command || null;
        const prose = f.fix && f.fix !== command ? f.fix : null;
        return (
          <View key={f.id} accessibilityRole="alert" style={{ borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.card, paddingHorizontal: space[3], paddingVertical: space[2], gap: space[2], flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center" }}>
            <View style={{ flexDirection: "row", gap: space[2], alignItems: "flex-start", flex: compact ? undefined : 1 }}>
              <View style={{ paddingTop: optical }}>
                <Icon name="TriangleAlert" size={16} color={c.statusWarning} />
              </View>
              <View style={{ flex: 1, gap: space[1] }}>
                <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{t("engine.banner.preflight", { detail: f.detail })}</Text>
                {prose ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{prose}</Text> : null}
              </View>
            </View>
            {command ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space[1], backgroundColor: c.surface2, borderRadius: radius.control, paddingLeft: space[2], flexShrink: 1 }}>
                <Text selectable style={{ flexShrink: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{command}</Text>
                <IconButton icon="Copy" label={t("engine.banner.copyFix")} onPress={() => void copyText(command).then(() => a.act("copy", async () => ({}), t("common.copied")))} />
              </View>
            ) : null}
          </View>
        );
      })}
    </>
  );
}
