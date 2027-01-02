// The key lists of Settings (docs/design/settings-layout.md): Kit, Repository and the Sources of This machine. Each row shows the
// effective value, the level and layer, the file label and key path, and the change path. The rows are read-only: a write
// goes through the controls of Board preferences and Run settings, never through a row.
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { Text, View } from "react-native";
import { configGet, configKeys, configRows, showValue } from "../shared/contracts";
import type { ConfigKeyRow } from "../shared/panel.ts";
import { REPOSITORY_GROUP, SourceBadge } from "./ApmSettings";
import { useT, type MessageKey } from "./i18n";
import { LoadError, MONO, SettingGroup, SettingRow, Skeleton, useUi } from "./kit";
import { changePathOf, configKeysKey, keysFor, machineGroups, rowsOfLevel, shownValue, type ChangePath, type Level, type MachineLayer } from "./settings-layout";
import { radius, space, type } from "./tokens";

const CHANGE_TEXT: Record<ChangePath, MessageKey> = {
  pr: "settings.key.pr", settings: "settings.key.settings", profile: "settings.key.profile", override: "settings.key.override", hand: "settings.key.hand", none: "settings.key.none",
};
const LEVEL_TEXT: Record<Level, MessageKey> = { kit: "settings.level.kit", repo: "settings.level.repo", machine: "settings.level.machine" };
const LAYER_TEXT: Record<MachineLayer, MessageKey> = {
  settings: "settings.layer.settings", repoSettings: "settings.layer.repoSettings", profile: "settings.layer.profile", runtime: "settings.layer.runtime",
};

// The key read of one repository. An answer for another repository is never used (`keysFor`), and the read runs again.
export function useKeyRows(repo: string) {
  const get = useRpc(configKeys);
  const q = useQuery({ queryKey: configKeysKey(repo), queryFn: () => get({ repo }) });
  const keys = keysFor(q.data, repo);
  const stale = !!q.data && !keys;
  useEffect(() => { if (stale) void q.refetch(); }, [stale]); // eslint-disable-line react-hooks/exhaustive-deps -- refetch is stable enough; the flag drives it
  return { q, keys };
}

function KeyRow({ row }: { row: ConfigKeyRow }) {
  const { c } = useUi();
  const t = useT();
  const shown = shownValue(row);
  const change = t(CHANGE_TEXT[changePathOf(row)]);
  const level = t(LEVEL_TEXT[row.level]);
  let text = t("settings.key.unset");
  if (shown.kind === "secret") text = shown.state === "set" ? t("settings.key.set") : t("settings.key.notSet");
  else if (shown.kind === "value") text = showValue(shown.value);
  const meta = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted } as const;
  return (
    <SettingRow label={row.key} mono wrapLabel
      badge={<Pill text={t("settings.key.pill", { level, layer: row.layer })} />}
      note={(
        <View accessible accessibilityLabel={t("settings.key.rowA11y", { key: row.key, level, change })} style={{ gap: space[1] }}>
          <Text selectable style={{ ...meta, fontFamily: MONO }}>{t("settings.key.where", { file: row.file, path: row.keyPath })}</Text>
          <Text style={meta}>{change}{row.note ? ` · ${row.note}` : ""}</Text>
        </View>
      )}>
      <Text selectable numberOfLines={3} style={{ fontFamily: shown.kind === "secret" ? undefined : MONO, fontSize: type.meta.fontSize, color: shown.kind === "value" ? c.foreground : c.foregroundMuted }}>{text}</Text>
    </SettingRow>
  );
}

function Pill({ text }: { text: string }) {
  const { c } = useUi();
  return (
    <View style={{ alignSelf: "center", height: 20, paddingHorizontal: space[2], borderRadius: radius.pill, justifyContent: "center", backgroundColor: c.surface2 }}>
      <Text numberOfLines={1} style={{ fontSize: type.caption.fontSize, fontWeight: type.caption.fontWeight, color: c.foregroundMuted }}>{text}</Text>
    </View>
  );
}

function Empty() {
  const { c } = useUi();
  const t = useT();
  return <SettingRow label={t("settings.key.empty")}><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("common.none")}</Text></SettingRow>;
}

// Kit: the defaults in force and the built-in rules. Repository: the values of the shared file. Both are read-only.
export function LevelKeys({ repo, level }: { repo: string; level: "kit" | "repo" }) {
  const t = useT();
  const { q, keys } = useKeyRows(repo);
  const rows = useMemo(() => (keys ? rowsOfLevel(keys.rows, level) : []), [keys, level]);
  if (q.isLoading || (q.data && !keys)) return <Skeleton h={56} />;
  // An older apm-flow has no key list: the repository values still show from the configuration read.
  if (!keys) return <>{q.error ? <LoadError what={t("settings.key.what", { repo })} error={q.error} onRetry={() => void q.refetch()} /> : null}{level === "repo" ? <LegacyRepositoryValues repo={repo} /> : null}</>;
  return (
    <SettingGroup title={t(LEVEL_TEXT[level])}>
      {rows.length ? rows.map((r) => <KeyRow key={r.key} row={r} />) : <Empty />}
    </SettingGroup>
  );
}

// This machine › Sources: where each machine-level value comes from, by layer.
export function MachineKeys({ repo }: { repo: string }) {
  const t = useT();
  const { q, keys } = useKeyRows(repo);
  const groups = useMemo(() => (keys ? machineGroups(keys.rows) : []), [keys]);
  if (q.isLoading || (q.data && !keys)) return <Skeleton h={56} />;
  if (!keys) return <LoadError what={t("settings.key.what", { repo })} error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <View style={{ gap: space[6] }}>
      {groups.length ? groups.map((g) => (
        <SettingGroup key={g.layer} title={t(LAYER_TEXT[g.layer])}>
          {g.rows.map((r) => <KeyRow key={r.key} row={r} />)}
        </SettingGroup>
      )) : <SettingGroup title={t("settings.level.machine")}><Empty /></SettingGroup>}
    </View>
  );
}

// The read of an apm-flow without `config --keys`: the repository facts of the configuration read, as About showed them.
function LegacyRepositoryValues({ repo }: { repo: string }) {
  const { c } = useUi();
  const t = useT();
  const get = useRpc(configGet);
  const q = useQuery({ queryKey: ["apm", "config", repo], queryFn: () => get({ repo }) });
  const rows = useMemo(() => (q.data ? configRows(q.data).get(REPOSITORY_GROUP) ?? [] : []), [q.data]);
  if (q.isLoading) return <Skeleton h={56} />;
  if (!q.data) return <LoadError what={t("settings.about.repoValuesWhat", { repo })} error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <SettingGroup title={t("settings.about.repoValuesTitle", { repo })}>
      {rows.length ? rows.map((r) => (
        <SettingRow key={r.key} label={r.key} mono wrapLabel badge={<SourceBadge source={r.source} />}>
          <Text selectable numberOfLines={3} style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{showValue(r.value)}</Text>
        </SettingRow>
      )) : <Empty />}
    </SettingGroup>
  );
}
