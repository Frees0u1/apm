import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { ghAccounts } from "../shared/contracts";
import { accountRows, githubKind, staleAccountError } from "./github-flow";
import type { ConfigData } from "./login";
import { Btn, GhBanner, MONO, msg, PickRow, SettingGroup, SettingInput, SettingRow, Sheet, useUi } from "./kit";
import { optical, radius, space, type } from "./tokens";

// The GitHub group of Settings → Board (docs/design.md 2.4.2): the detected account by default, a choice only when there is one, and
// sign-in and repair beside the connection status. The draft values live in the Board form; Save checks them against the repositories.
export function GitHubGroup(p: {
  data: ConfigData; ghUser: string; ghPath: string; gen: number; errors: { ghUser?: string; ghPath?: string };
  onUser(v: string): void; onPath(v: string): void; onRetry(): void;
}) {
  const { c } = useUi();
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
  const stale = p.errors.ghUser ?? staleAccountError(q.data, saved.ghUser);
  const recheck = () => {
    const path = p.ghPath.trim();
    if (path && path !== checked) setChecked(path); else void q.refetch();
    p.onRetry();
  };
  const dot = <View style={{ width: 8, height: 8, borderRadius: radius.control - optical, backgroundColor: c.statusSuccess }} />;
  const pathField = (label: string, key: string) => (
    <SettingInput label={label} value={p.ghPath} resetKey={`${key}${p.gen}`} placeholder="gh" mono invalid={!!p.errors.ghPath} onChangeText={p.onPath} />
  );
  const showAdvanced = advanced || !!p.errors.ghPath;
  const chosenLabel = p.ghUser === "" ? "Use the active gh account" : p.ghUser;
  return (
    <>
      <SettingGroup title="GitHub">
        <SettingRow label="Signed in as">
          {p.data.user ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
              {dot}
              <Text style={{ fontSize: type.body.fontSize, color: c.foreground }}>{p.data.user}</Text>
              <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>via gh</Text>
            </View>
          ) : <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{p.data.login === "pending" ? "…" : "Not signed in"}</Text>}
        </SettingRow>
        {kind === "choose" ? (
          <SettingRow label="Account" error={stale}>
            <Btn kind="secondary" label={chosenLabel} iconRight="ChevronDown" a11y="Choose the GitHub account" onPress={() => setPicking(true)} />
          </SettingRow>
        ) : null}
        {kind === "typed" ? (
          <SettingRow label="Account" error={p.errors.ghUser}>
            <SettingInput label="Account" value={p.ghUser} resetKey={p.gen} placeholder="Active gh account" invalid={!!p.errors.ghUser} onChangeText={p.onUser} />
          </SettingRow>
        ) : null}
        {kind === "signed-out" ? <View style={{ padding: space[3] }}><GhBanner toast={toast} onRetry={recheck} /></View> : null}
        {kind === "missing" ? (
          <SettingRow label="GitHub CLI" note={<Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>gh was not found at this path. Install it from cli.github.com, or enter its full path.</Text>} error={p.errors.ghPath}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap" }}>
              <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 160 }}>{pathField("Path to gh", "r")}</View>
              <Btn kind="secondary" label="Check again" a11y="Check again for gh" onPress={recheck} />
            </View>
          </SettingRow>
        ) : null}
        {q.error ? <SettingRow label="Accounts" error={`Couldn't list the gh accounts: ${msg(q.error)}`} /> : q.data?.error ? <SettingRow label="Accounts" error={q.data.error} /> : null}
      </SettingGroup>
      <SettingGroup title="Advanced" aside={<Btn kind="quiet" iconRight={showAdvanced ? "ChevronUp" : "ChevronDown"} label={showAdvanced ? "Hide" : "Show"} a11y={showAdvanced ? "Hide gh Advanced" : "Show gh Advanced"} onPress={() => setAdvanced((a) => !a)} />}>
        {showAdvanced ? (
          <SettingRow label="gh path" error={kind === "missing" ? null : p.errors.ghPath}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[2], flexWrap: "wrap" }}>
              <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 160 }}>{pathField("gh path", "a")}</View>
              <Btn kind="secondary" label="Check" a11y="Check this gh path" onPress={recheck} />
            </View>
          </SettingRow>
        ) : <SettingRow label="gh path"><Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: MONO, fontSize: type.body.fontSize, color: c.foregroundMuted }}>{p.ghPath}</Text></SettingRow>}
      </SettingGroup>
      <Sheet title="GitHub account" open={picking} onOpenChange={setPicking} contentContainerStyle={{ padding: space[2] }}>
        <PickRow label="Use the active gh account" current={rows.useActive.current} onPress={() => { p.onUser(""); setPicking(false); }} />
        {rows.accounts.map((a) => (
          <PickRow key={a.login} label={a.login} current={a.current}
            detail={a.signedOut ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>Signed out</Text> : a.active ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>Active</Text> : null}
            onPress={() => { p.onUser(a.login); setPicking(false); }} />
        ))}
      </Sheet>
    </>
  );
}
