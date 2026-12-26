import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { ghAccounts } from "../shared/contracts";
import { accountRows, githubKind, staleAccountError } from "./github-flow";
import { useT } from "./i18n";
import type { ConfigData } from "./login";
import { Btn, GhBanner, MONO, msg, PickRow, SettingGroup, SettingInput, SettingRow, Sheet, useUi } from "./kit";
import { optical, radius, space, type } from "./tokens";

const GH_BIN = "gh";

// The GitHub group of Settings (docs/design.md 2.4.2): the detected account by default, a choice only when there is one, and
// sign-in and repair beside the connection status. The draft values live in the Board form; Save checks them against the repositories.
export function GitHubGroup(p: {
  data: ConfigData; ghUser: string; ghPath: string; gen: number; errors: { ghUser?: string; ghPath?: string };
  onUser(v: string): void; onPath(v: string): void; onRetry(): void;
}) {
  const { c } = useUi();
  const t = useT();
  const toast = useToast();
  const list = useRpc(ghAccounts);
  // The path the list was read with: it changes on Check again, not on every key, so a half-typed path starts no gh.
  const [checked, setChecked] = useState(p.data.settings.ghPath);
  // Save and Discard bump `gen`: the list is read again with the stored path.
  const [seenGen, setSeenGen] = useState(p.gen);
  if (seenGen !== p.gen) { setSeenGen(p.gen); setChecked(p.data.settings.ghPath); }
  const [advanced, setAdvanced] = useState(false);
  const [picking, setPicking] = useState(false);
  const q = useQuery({ queryKey: ["apm", "gh-accounts", checked], queryFn: () => list({ ghPath: checked }), staleTime: 30_000 });
  const saved = p.data.settings;
  const kind = githubKind(q.data, saved.ghUser, p.data.login);
  const rows = accountRows(q.data?.accounts ?? [], p.ghUser);
  const stale = p.errors.ghUser ?? staleAccountError(q.data, saved.ghUser, t);
  const recheck = () => {
    const path = p.ghPath.trim();
    if (path && path !== checked) setChecked(path); else void q.refetch();
    p.onRetry();
  };
  const dot = <View style={{ width: 8, height: 8, borderRadius: radius.control - optical, backgroundColor: c.statusSuccess }} />;
  const pathField = (label: string, key: string) => (
    <SettingInput label={label} value={p.ghPath} resetKey={`${key}${p.gen}`} placeholder={GH_BIN} mono invalid={!!p.errors.ghPath} onChangeText={p.onPath} />
  );
  const showAdvanced = advanced || !!p.errors.ghPath;
  const chosenLabel = p.ghUser === "" ? t("engine.github.useActiveAccount") : p.ghUser;
  return (
    <>
      <SettingGroup title={t("common.github")}>
        <SettingRow label={t("engine.github.signedInAs")}>
          {p.data.user ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
              {dot}
              <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{p.data.user}</Text>
              <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("engine.github.viaGh")}</Text>
            </View>
          ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{p.data.login === "pending" ? "…" : t("engine.github.notSignedIn")}</Text>}
        </SettingRow>
        {kind === "choose" ? (
          <SettingRow label={t("engine.github.account")} error={stale}>
            <Btn kind="secondary" label={chosenLabel} iconRight="ChevronDown" a11y={t("engine.github.chooseAccountA11y")} onPress={() => setPicking(true)} />
          </SettingRow>
        ) : null}
        {kind === "typed" ? (
          <SettingRow label={t("engine.github.account")} error={p.errors.ghUser}>
            <SettingInput label={t("engine.github.account")} value={p.ghUser} resetKey={p.gen} placeholder={t("engine.github.activeAccountPlaceholder")} invalid={!!p.errors.ghUser} onChangeText={p.onUser} />
          </SettingRow>
        ) : null}
        {kind === "signed-out" ? <View style={{ padding: space[3] }}><GhBanner toast={toast} onRetry={recheck} /></View> : null}
        {kind === "missing" ? (
          <SettingRow label={t("engine.github.cli")} note={<Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{t("engine.github.cliMissing")}</Text>} error={p.errors.ghPath}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap" }}>
              <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 160 }}>{pathField(t("engine.github.pathToGh"), "r")}</View>
              <Btn kind="secondary" label={t("engine.github.checkAgain")} a11y={t("engine.github.checkAgainA11y")} onPress={recheck} />
            </View>
          </SettingRow>
        ) : null}
        {q.error ? <SettingRow label={t("engine.github.accounts")} error={t("engine.github.listFailed", { error: msg(q.error) })} /> : q.data?.error ? <SettingRow label={t("engine.github.accounts")} error={q.data.error} /> : null}
      </SettingGroup>
      <SettingGroup title={t("engine.github.advanced")} aside={<Btn kind="quiet" iconRight={showAdvanced ? "ChevronUp" : "ChevronDown"} label={t(showAdvanced ? "common.hide" : "common.show")} a11y={t(showAdvanced ? "engine.github.hideAdvancedA11y" : "engine.github.showAdvancedA11y")} onPress={() => setAdvanced((a) => !a)} />}>
        {showAdvanced ? (
          <SettingRow label={t("engine.github.ghPath")} error={kind === "missing" ? null : p.errors.ghPath}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap" }}>
              <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 160 }}>{pathField(t("engine.github.ghPath"), "a")}</View>
              <Btn kind="secondary" label={t("common.check")} a11y={t("engine.github.checkPathA11y")} onPress={recheck} />
            </View>
          </SettingRow>
        ) : <SettingRow label={t("engine.github.ghPath")}><Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: MONO, fontSize: type.body.fontSize, color: c.foregroundMuted }}>{p.ghPath}</Text></SettingRow>}
      </SettingGroup>
      <Sheet title={t("engine.github.accountSheetTitle")} open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: space[2] }}>
        <PickRow label={t("engine.github.useActiveAccount")} current={rows.useActive.current} onPress={() => { p.onUser(""); setPicking(false); }} />
        {rows.accounts.map((a) => (
          <PickRow key={a.login} label={a.login} current={a.current}
            detail={a.signedOut ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("engine.github.signedOut")}</Text> : a.active ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("common.active")}</Text> : null}
            onPress={() => { p.onUser(a.login); setPicking(false); }} />
        ))}
      </Sheet>
    </>
  );
}
