// The Host section of the Machine page (docs/board.md, Machine page): host info, machine engine
// tick state, GitHub rate limit when present, and deduplicated host health warnings once per machine.
import { copyText, Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { MachineFeed } from "../shared/contracts.ts";
import { rateLimitText } from "./engine-text";
import { useT } from "./i18n";
import { useBoardTimeZone } from "./language";
import { useMachine } from "./MachineContext";
import { cliText, engineSummaryText, hostWarnings, pluginText, repoTickRows, warningStyle, warningText } from "./machine-host";
import { IconButton, MONO, useUi } from "./kit";
import { Group, Row } from "./panel-kit";
import { optical, radius, space, type } from "./tokens";
import { useNow } from "./useNow";

export function MachineHostPanel() {
  const { c } = useUi();
  const t = useT();
  const timeZone = useBoardTimeZone();
  const now = useNow(1000);
  const { feed } = useMachine();
  if (!feed) return null;
  const rate = rateLimitText({ rateLimit: feed.health.rateLimit, rateLimitBackoff: feed.health.rateLimitBackoff } as never, now, t, timeZone);
  const warnings = hostWarnings(feed.health);
  return (
    <View testID="machine-host" style={{ gap: space[2] }}>
      <Group>
        <Row first dense icon="Server" title={t("shell.machine.host.hostname")} meta={feed.hostname} />
        <Row dense icon="Puzzle" title={t("shell.machine.host.plugin")} meta={pluginText(feed.versions, t)} metaColor={feed.versions.pluginDrift ? c.statusWarning : undefined} />
        {cliText(feed.versions) ? <Row dense icon="Terminal" title={t("shell.machine.host.cli")} meta={cliText(feed.versions)!} /> : null}
        <Row dense icon="Activity" title={t("shell.machine.host.engine")} meta={engineSummaryText(feed.engines, t)} />
        {rate ? <Row dense icon="Github" vendor="github" title={t("common.github")} meta={rate.text} metaColor={rate.limited ? c.statusDanger : undefined} /> : null}
      </Group>
      <EngineTickList feed={feed} />
      <WarningList feed={feed} warnings={warnings} />
    </View>
  );
}

function EngineTickList({ feed }: { feed: MachineFeed }) {
  const t = useT();
  const rows = repoTickRows(feed.engines);
  if (!rows.length) {
    return (
      <Group>
        <Row first icon="Info" title={t("shell.machine.host.noRepos")} />
      </Group>
    );
  }
  return (
    <Group>
      {rows.map((r, i) => {
        let icon = "CheckCircle2";
        if (r.error) icon = "AlertCircle";
        else if (r.stale) icon = "Clock";
        let meta = r.error;
        if (!meta) {
          if (r.stale) meta = t("shell.machine.host.stale");
          else if (r.running) meta = t("shell.machine.host.running");
          else meta = t("shell.machine.host.idle");
        }
        return (
          <Row
            key={r.repo}
            first={i === 0}
            dense
            icon={icon}
            title={r.repo}
            meta={meta}
          />
        );
      })}
    </Group>
  );
}

function WarningList({ feed, warnings }: { feed: MachineFeed; warnings: ReturnType<typeof hostWarnings> }) {
  const { c, compact } = useUi();
  const t = useT();
  if (!warnings.length) {
    return (
      <Group>
        <Row first icon="CheckCircle2" title={t("shell.machine.host.noWarnings")} />
      </Group>
    );
  }
  return (
    <View style={{ gap: space[2] }}>
      {warnings.map((w) => {
        const command = w.command ?? null;
        const prose = w.fix && w.fix !== command ? w.fix : null;
        const text = warningText(w, feed, t);
        const style = warningStyle(w.severity);
        const frame = c[style.color];
        return (
          <View key={w.id} accessibilityRole="alert" style={{ backgroundColor: c.surface1, borderWidth: 1, borderColor: frame, borderRadius: radius.card, paddingHorizontal: space[3], paddingVertical: space[2], gap: space[2], flexDirection: compact ? "column" : "row", alignItems: compact ? "stretch" : "center" }}>
            <View style={{ flexDirection: "row", gap: space[2], alignItems: "flex-start", flex: compact ? undefined : 1 }}>
              <View style={{ paddingTop: optical }}>
                <Icon name={style.icon} size={16} color={frame} />
              </View>
              <View style={{ flex: 1, gap: space[1] }}>
                <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{text.title}</Text>
                <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{text.detail}</Text>
                {prose ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{prose}</Text> : null}
                {w.repos.length ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{w.repos.join(", ")}</Text> : null}
              </View>
            </View>
            {command ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space[1], backgroundColor: c.surface2, borderRadius: radius.control, paddingLeft: space[2], flexShrink: 1 }}>
                <Text selectable style={{ flexShrink: 1, fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{command}</Text>
                <IconButton icon="Copy" label={t("shell.machine.host.copyFix")} onPress={() => void copyText(command)} />
              </View>
            ) : null}
          </View>
        );
      })}
    </View>
  );
}
