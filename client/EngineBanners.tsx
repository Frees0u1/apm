import { copyText, Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { ago, engineHeader, type EngineStatus } from "../shared/contracts";
import { Banner, Btn, IconButton, MONO, useUi } from "./kit";
import { useNow } from "./useNow";
import { optical, radius, space, type } from "./tokens";

export interface BannerAct {
  act(key: string, fn: () => Promise<unknown>, ok?: string): void;
}

// Banners above the columns: the engine's error and every failed preflight check (prose fix + optional copyable command).
export function EngineBanners({ data, a, repo, onCreateSupervisor, onBindClaim }: { data: EngineStatus | null; a: BannerAct; repo?: string; onCreateSupervisor?: () => Promise<unknown>; onBindClaim?: () => Promise<unknown> }) {
  const { c, compact } = useUi();
  const now = useNow(1000);
  if (!data) return null;
  const h = engineHeader(data, now);
  const failed = data.panel?.preflight?.failed ?? [];
  const stale = data.panel?.supervisor?.stale ?? null;
  const healthError = data.panel?.health?.error ?? null;
  const briefError = healthError
    ? healthError.split("; ").filter((part) => part.startsWith("supervisor brief ")).at(-1) ?? null
    : null;
  const staleText = stale
    ? `Supervisor briefs are stale: ${stale.pending} waiting, oldest ${ago(stale.oldestAt, now)}${briefError ? `. Last error: ${briefError}` : ""}`
    : null;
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
            <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>Supervisor has no autopilot rights</Text>
          </View>
          <Btn kind="accent" label="Create new supervisor" a11y="Create a new supervisor with autopilot rights" onPress={() => void a.act("create-supervisor", onCreateSupervisor)} />
        </View>
      ) : null}
      {data.panel?.supervisorMode === "autopilot" && data.panel.supervisor?.claim && !data.panel.supervisor.claim.bound && repo && onBindClaim ? (
        <View accessibilityRole="alert" style={{ borderWidth: 1, borderColor: c.statusWarning, borderRadius: radius.card, paddingHorizontal: space[3], paddingVertical: space[2], gap: space[2], flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center" }}>
          <View style={{ flexDirection: "row", gap: space[2], alignItems: "center", flex: compact ? undefined : 1 }}>
            <Icon name="TriangleAlert" size={16} color={c.statusWarning} />
            <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>A supervisor chat is claimed without autopilot rights</Text>
          </View>
          <Btn kind="accent" label="Bind this chat" a11y="Give autopilot rights to the chat that claimed the supervisor" onPress={() => void a.act("bind-claim", onBindClaim)} />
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
                <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>Preflight: {f.detail}</Text>
                {prose ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{prose}</Text> : null}
              </View>
            </View>
            {command ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space[1], backgroundColor: c.surface2, borderRadius: radius.control, paddingLeft: space[2], flexShrink: 1 }}>
                <Text selectable style={{ flexShrink: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{command}</Text>
                <IconButton icon="Copy" label="Copy the fix" onPress={() => void copyText(command).then(() => a.act("copy", async () => ({}), "Copied"))} />
              </View>
            ) : null}
          </View>
        );
      })}
    </>
  );
}
