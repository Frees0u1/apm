// The key lists of Settings (docs/design/settings-layout.md): Kit, Repository and the Sources of This machine. Each row shows the
// effective value, the level and layer, the file label and key path, and the change path. The rows are read-only: a write
// goes through the controls of Board preferences and Run settings, never through a row.
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { Text, View } from "react-native";
import { configGet, configRows, showValue } from "../shared/contracts";
import type { ConfigKeyRow, ConfigKeys } from "../shared/panel.ts";
import { REPOSITORY_GROUP, SourceBadge } from "./ApmSettings";
import { useT, type MessageKey } from "./i18n";
import { Banner, InfoTip, LoadError, MONO, msg, SettingGroup, SettingRow, Skeleton, useUi } from "./kit";
import { useConfigReads } from "./settings-reads";
import { rowLabel } from "./setting-labels";
import {
  formatReadOnlyValue, groupLevelRows, groupTipContent, groupTitleKey, repoConfigFile, rowNote, sourceBadgeText,
  type FormattedValue, type SettingsGroupId,
} from "./settings-keys";
import { changePathOf, keyProblems, machineGroups, rowFile, rowsOfLevel, shownValue, type ChangePath, type Level, type MachineLayer } from "./settings-layout";
import { optical, radius, space, type } from "./tokens";

const CHANGE_TEXT: Record<ChangePath, MessageKey> = {
  pr: "settings.key.pr", settings: "settings.key.settings", profile: "settings.key.profile", override: "settings.key.override", hand: "settings.key.hand", none: "settings.key.none",
};
const LEVEL_TEXT: Record<Level, MessageKey> = { kit: "settings.level.kit", repo: "settings.level.repo", machine: "settings.level.machine" };
const LAYER_TEXT: Record<MachineLayer, MessageKey> = {
  settings: "settings.layer.settings", repoSettings: "settings.layer.repoSettings", profile: "settings.layer.profile", runtime: "settings.layer.runtime",
};

// The key read of one repository. An answer for another repository is never used (`keysFor`), and the read runs again. A list
// that the configuration read contradicts (another revision) waits until both read again (client/settings-reads.ts).
function useKeyRows(repo: string) {
  const { keys: q, k, blocked } = useConfigReads(repo, "keys");
  const stale = !!q.data && !k;
  const { refetch } = q;
  useEffect(() => { if (stale) void refetch(); }, [stale, refetch]);
  return { q, keys: blocked ? undefined : k, waiting: blocked || stale };
}

// What the read reports: the errors of the key list (for example a configuration that cannot resolve, which names the migration)
// and a failed refresh that leaves the cached rows on screen. Each comes with a Retry.
function Problems({ q, keys, repo }: { q: UseQueryResult<ConfigKeys>; keys: ConfigKeys | undefined; repo: string }) {
  const t = useT();
  const texts = keyProblems(keys, q.error ? t("settings.key.refreshFailed", { repo, error: msg(q.error) }) : null);
  return <>{texts.map((text) => <Banner key={text} text={text} onRetry={() => void q.refetch()} />)}</>;
}

function KeyRow({ row, repoFile }: { row: ConfigKeyRow; repoFile?: string }) {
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
    <SettingRow {...rowLabel(row.key, t)} wrapLabel
      badge={<Pill text={t("settings.key.pill", { level, layer: row.layer })} />}
      note={(
        <View style={{ gap: space[1] }}>
          <Text selectable style={{ ...meta, fontFamily: MONO }}>{t("settings.key.where", { file: rowFile(row, repoFile), path: row.keyPath })}</Text>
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

function GroupTip({ group, level, repoFile }: { group: SettingsGroupId; level: "repo" | "kit"; repoFile?: string }) {
  const t = useT();
  return <InfoTip id={`settings-${level}-${group}`} content={groupTipContent(group, level, repoFile, t)} />;
}

function ValueView({ formatted }: { formatted: FormattedValue }) {
  const { c } = useUi();
  if (formatted.kind === "none") {
    return <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{formatted.text}</Text>;
  }
  if (formatted.kind === "secret") {
    return <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: formatted.state === "set" ? c.foreground : c.foregroundMuted }}>{formatted.text}</Text>;
  }
  if (formatted.kind === "text") {
    return (
      <Text selectable style={{ fontFamily: formatted.mono ? MONO : undefined, fontSize: formatted.mono ? type.meta.fontSize : type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>
        {formatted.text}
      </Text>
    );
  }
  if (formatted.kind === "chips") {
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1] }}>
        {formatted.items.map((item, i) => (
          <View key={`${item}-${i}`} style={{ paddingHorizontal: space[2], paddingVertical: optical, borderRadius: radius.pill, backgroundColor: c.surface2 }}>
            <Text selectable style={{ fontFamily: formatted.mono ? MONO : undefined, fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foreground }}>{item}</Text>
          </View>
        ))}
      </View>
    );
  }
  return (
    <View style={{ gap: space[1] }}>
      {formatted.items.map((item, i) => (
        <Text key={`${item}-${i}`} selectable style={{ fontFamily: formatted.mono ? MONO : undefined, fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foreground }}>{item}</Text>
      ))}
    </View>
  );
}

// Read-only summary row for Repository and Kit tabs: plain localized label, muted selectable mono key,
// formatted non-JSON value with no field borders, and a single-language source badge.
// On the Kit tab, each row also keeps its per-row change path (settings.yml, profile, or No change path).
function SummaryRow({ row, level }: { row: ConfigKeyRow; level: "kit" | "repo" }) {
  const { c, compact } = useUi();
  const t = useT();
  const formatted = formatReadOnlyValue(row, t);
  const engineNote = rowNote(row);
  const kitChange = level === "kit" ? t(CHANGE_TEXT[changePathOf(row)]) : null;
  const noteText = [kitChange, engineNote].filter(Boolean).join(" · ") || null;
  const badge = <Pill text={sourceBadgeText(row, t)} />;
  // The plain label comes from the shared catalog (client/setting-labels.ts). A key with no label shows the raw key as the label.
  const { label, mono, keyLine } = rowLabel(row.key, t);
  const labelBlock = (
    <View style={{ gap: optical }}>
      <Text selectable={mono} style={{ fontFamily: mono ? MONO : undefined, fontSize: mono ? type.meta.fontSize : type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: mono ? undefined : "500", color: c.foreground }}>{label}</Text>
      {keyLine ? <Text selectable style={{ fontFamily: MONO, fontSize: type.caption.fontSize, lineHeight: type.caption.lineHeight, color: c.foregroundMuted }}>{keyLine}</Text> : null}
    </View>
  );
  const valueBlock = (
    <View style={{ gap: space[1], alignItems: "flex-start" }}>
      <ValueView formatted={formatted} />
      {noteText ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{noteText}</Text> : null}
    </View>
  );
  if (compact) {
    return (
      <View style={{ minHeight: 52, paddingHorizontal: space[4], paddingVertical: space[3], gap: space[2] }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space[2] }}>
          <View style={{ flex: 1, minWidth: 0 }}>{labelBlock}</View>
          {badge}
        </View>
        {valueBlock}
      </View>
    );
  }
  return (
    <View style={{ minHeight: 52, paddingHorizontal: space[4], paddingVertical: space[3], flexDirection: "row", alignItems: "center", gap: space[4] }}>
      <View style={{ width: 240, flexShrink: 0 }}>{labelBlock}</View>
      <View style={{ flex: 1, minWidth: 0 }}>{valueBlock}</View>
      {badge}
    </View>
  );
}

function LevelHeader({ level, repoFile }: { level: "kit" | "repo"; repoFile?: string }) {
  const { c } = useUi();
  const t = useT();
  const meta = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted } as const;
  if (level === "repo") {
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
        <Text style={meta}>{t("settings.level.repoSummary")}</Text>
        <Text selectable style={{ ...meta, fontFamily: MONO }}>{repoConfigFile(repoFile)}</Text>
      </View>
    );
  }
  return <Text style={meta}>{t("settings.level.kitSummary")}</Text>;
}

// Kit: the defaults in force and the built-in rules. Repository: the values of the shared file. Both are read-only.
export function LevelKeys({ repo, level }: { repo: string; level: "kit" | "repo" }) {
  const t = useT();
  const { q, keys, waiting } = useKeyRows(repo);
  const groups = useMemo(() => (keys ? groupLevelRows(rowsOfLevel(keys.rows, level)) : []), [keys, level]);
  if (q.isLoading || waiting) return <Skeleton h={56} />;
  // An older apm-flow has no key list: the repository values still show from the configuration read.
  if (!keys) return <>{q.error ? <LoadError what={t("settings.key.what", { repo })} error={q.error} onRetry={() => void q.refetch()} /> : null}{level === "repo" ? <LegacyRepositoryValues repo={repo} /> : null}</>;
  return (
    <View style={{ gap: space[5] }}>
      <Problems q={q} keys={keys} repo={repo} />
      <LevelHeader level={level} repoFile={keys.repoFile} />
      {groups.length ? groups.map((g) => (
        <SettingGroup key={g.id} title={t(groupTitleKey(g.id))} tip={<GroupTip group={g.id} level={level} repoFile={keys.repoFile} />}>
          {g.rows.map((r) => <SummaryRow key={r.key} row={r} level={level} />)}
        </SettingGroup>
      )) : (
        <SettingGroup title={t(LEVEL_TEXT[level])}><Empty /></SettingGroup>
      )}
    </View>
  );
}

// This machine › Sources: where each machine-level value comes from, by layer.
export function MachineKeys({ repo }: { repo: string }) {
  const t = useT();
  const { q, keys, waiting } = useKeyRows(repo);
  const groups = useMemo(() => (keys ? machineGroups(keys.rows) : []), [keys]);
  if (q.isLoading || waiting) return <Skeleton h={56} />;
  if (!keys) return <LoadError what={t("settings.key.what", { repo })} error={q.error} onRetry={() => void q.refetch()} />;
  return (
    <View style={{ gap: space[6] }}>
      <Problems q={q} keys={keys} repo={repo} />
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
        <SettingRow key={r.key} {...rowLabel(r.key, t)} wrapLabel badge={<SourceBadge source={r.source} />}>
          <Text selectable numberOfLines={3} style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground }}>{showValue(r.value)}</Text>
        </SettingRow>
      )) : <Empty />}
    </SettingGroup>
  );
}
