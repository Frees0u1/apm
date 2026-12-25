import { useRpc } from "@getpaseo/plugin/client";
import { copyText, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useConfirm } from "./useConfirm";
import { Text, View } from "react-native";
import {
  changedLiveUpdates, checkPayloadUrl, liveUpdatesDraft, liveUpdatesState, settingsSchema, webhookNewSecret, webhookSetupCommand, withLiveUpdates,
  type LiveUpdatesDraft, type LiveUpdatesState, type Settings,
} from "../shared/contracts";
import { age } from "./format";
import { useT, type MessageKey } from "./i18n";
import type { ConfigData } from "./login";
import { Btn, InlineError, MONO, msg, SettingGroup, SettingInput, SettingRow, Switch, useUi } from "./kit";
import { contentWidth, optical, space, type } from "./tokens";
import { useWebhookStatus, WEBHOOK_STATUS_KEY } from "./useWebhookStatus";

const FIELDS = ["host", "port", "path", "secret", "publicUrl"] as const;
// Example values for the input hints: an address and a path, which no language changes.
const EXAMPLE_URL = (path: string) => `https://proxy.example.com${path}`;
const EXAMPLE_PATH = "/apm/webhook";
type Errors = Partial<Record<(typeof FIELDS)[number], string>>;

// `liveUpdatesState` (shared/) names its state and action in English: the board maps each to a catalog key.
const STATE: Record<LiveUpdatesState["state"], MessageKey> = {
  Off: "settings.live.stateOff",
  "Set up": "settings.live.stateSetUp",
  Checking: "settings.live.stateChecking",
  "Waiting for first delivery": "settings.live.stateWaiting",
  Receiving: "settings.live.stateReceiving",
  "Needs repair": "settings.live.stateRepair",
};
const ACTION: Record<LiveUpdatesState["action"], { labelKey: MessageKey; a11yKey: MessageKey }> = {
  "Set up": { labelKey: "settings.live.actionSetUp", a11yKey: "settings.live.actionSetUpA11y" },
  Repair: { labelKey: "settings.live.actionRepair", a11yKey: "settings.live.actionRepairA11y" },
  Manage: { labelKey: "settings.live.actionManage", a11yKey: "settings.live.actionManageA11y" },
};

// The Live updates row of Settings: the state in words and its one action (docs/board.md "Live updates").
export function LiveUpdatesRow({ webhook, onOpen }: { webhook: Settings["webhook"]; onOpen(): void }) {
  const { c } = useUi();
  const t = useT();
  const q = useWebhookStatus();
  const { state, action } = liveUpdatesState(webhook, q.data);
  return (
    <SettingRow label={t("settings.live.title")} trailing={<Btn kind="secondary" label={t(ACTION[action].labelKey)} a11y={t(ACTION[action].a11yKey)} onPress={onOpen} />}>
      <Text style={{ flexShrink: 1, fontSize: type.body.fontSize, color: state === "Needs repair" ? c.statusDanger : c.foregroundMuted }}>{t(STATE[state])}</Text>
    </SettingRow>
  );
}

// Live updates (docs/design.md 2.4.2): one flow to connect or repair GitHub webhooks. It saves only the Live updates webhook keys, onto the
// latest stored settings, so a Board form draft and every other key stay as they are. A save error shows beside this flow's own Save.
export function LiveUpdatesFlow({ data, pad, onBack }: { data: ConfigData; pad: number; onBack(): void }) {
  const { c } = useUi();
  const t = useT();
  const toast = useToast();
  const qc = useQueryClient();
  const status = useWebhookStatus();
  const newSecret = useRpc(webhookNewSecret);
  const stored = data.settings.webhook;
  // `base` is what the flow showed when it opened or last saved: Save writes only the keys the user changed from it.
  const [base, setBase] = useState<LiveUpdatesDraft>(() => liveUpdatesDraft(stored));
  const [draft, setDraft] = useState<LiveUpdatesDraft>(base);
  const [errors, setErrors] = useState<Errors>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  // The text inputs are uncontrolled: a new key shows another value (a generated secret, a corrected URL).
  const [nonce, setNonce] = useState(0);
  // Replacing a saved secret breaks the GitHub webhook that still signs with the old one (its deliveries get 401): ask once, in place.
  const confirm = useConfirm(null);
  const sure = confirm.armed !== null;
  const patch = (p: Partial<LiveUpdatesDraft>) => { setDraft((d) => ({ ...d, ...p })); setSaveError(null); };
  const copy = (text: string) => void copyText(text).then(() => toast.show(t("common.copied")), () => toast.error(t("common.copyFailed")));
  const changes = changedLiveUpdates(base, draft);
  const dirty = Object.keys(changes).length > 0;
  const check = draft.publicUrl ? checkPayloadUrl(draft.publicUrl, draft.path) : null;
  const s = status.data;
  const rejected = !!s && s.lastRejected !== null && s.lastRejected > (s.lastDelivery ?? 0);
  const { state } = liveUpdatesState(stored, s);

  const generate = useMutation({
    mutationFn: () => newSecret({}),
    onSuccess: ({ secret }) => { patch({ secret }); setNonce((n) => n + 1); confirm.clear(); },
    onError: (e) => toast.error(t("settings.live.generateFailed", { error: msg(e) })),
  });
  const mut = useMutation({
    mutationFn: (next: Settings) => data.save(next),
    // Show what was stored (host and path are trimmed on save), so the flow is clean again and Save reads Saved.
    onSuccess: async (_, next) => {
      const now = liveUpdatesDraft(next.webhook);
      setBase(now); setDraft(now); setNonce((n) => n + 1); setErrors({}); await qc.invalidateQueries({ queryKey: WEBHOOK_STATUS_KEY }); toast.show(t("settings.live.saved"), { variant: "success" }); },
    onError: (e) => setSaveError(msg(e)),
  });
  const submit = () => {
    const next: Errors = {};
    // A stored host-only address still loads: it is refused only when the user changes it here.
    if (changes.publicUrl !== undefined && check && !check.ok) next.publicUrl = check.error;
    const parsed = settingsSchema.safeParse(withLiveUpdates(data.settings, changes));
    if (!parsed.success) {
      for (const i of parsed.error.issues) {
        const f = i.path[0] === "webhook" ? FIELDS.find((x) => x === i.path[1]) : undefined;
        if (f) next[f] ??= i.message;
      }
      if (!Object.keys(next).length) return setSaveError(parsed.error.issues[0]?.message ?? t("settings.live.checkSettings"));
    }
    setErrors(next);
    if (Object.keys(next).length) {
      if (next.host || next.port || next.path) setAdvanced(true);
      return;
    }
    if (!parsed.success) return;
    setSaveError(null);
    mut.mutate(parsed.data);
  };
  const discard = () => { const now = liveUpdatesDraft(stored); setBase(now); setDraft(now); setErrors({}); setSaveError(null); confirm.clear(); setNonce((n) => n + 1); mut.reset(); };

  const note = (text: string) => <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{text}</Text>;
  const secretActions = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
      <Btn kind={sure ? "warning" : "secondary"} label={generate.isPending ? t("settings.live.generating") : sure ? t("settings.live.replaceSecret") : stored.secret ? t("settings.live.replace") : t("settings.live.generate")} a11y={sure ? t("settings.live.replaceA11y") : t("settings.live.generateA11y")} disabled={generate.isPending}
        onPress={() => { if (stored.secret && !sure) return void confirm.press("secret"); generate.mutate(); }} />
      {sure ? <Btn kind="quiet" label={t("common.cancel")} a11y={t("settings.live.keepSecretA11y")} onPress={confirm.clear} /> : null}
      <Btn kind="secondary" label={t("common.copy")} a11y={t("settings.live.copySecretA11y")} disabled={!draft.secret} onPress={() => copy(draft.secret)} />
    </View>
  );
  const sureNote = sure ? note(t("settings.live.replaceNote")) : null;
  const storedUrl = stored.publicUrl ? checkPayloadUrl(stored.publicUrl, stored.path) : null;
  const noSetup = !stored.publicUrl ? t("settings.live.saveUrlFirst") : storedUrl && !storedUrl.ok ? t("settings.live.urlIncomplete", { error: storedUrl.error }) : !stored.secret ? t("settings.live.saveSecretFirst") : dirty ? t("settings.live.saveChangesFirst") : null;
  const saved = mut.isSuccess && !dirty;
  const firstDelivery = !stored.enabled ? t("settings.live.deliveryOff")
    : !s ? "…"
    : s.error ? s.error
    : !s.listening ? t("settings.live.notListening")
    : rejected ? t("settings.live.refused")
    : s.lastDelivery !== null ? t("settings.live.receiving", { age: age(new Date(s.lastDelivery).toISOString()) })
    : t("settings.live.waiting");
  const bad = !!stored.enabled && !!s && (!!s.error || !s.listening || rejected);

  return (
    <View style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", gap: space[6] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
            <Btn kind="quiet" icon="ChevronLeft" label={t("settings.live.backLabel")} a11y={t("settings.live.backA11y")} onPress={onBack} />
            <Text accessibilityRole="header" style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>{t("settings.live.title")}</Text>
            <Text style={{ fontSize: type.body.fontSize, color: state === "Needs repair" ? c.statusDanger : c.foregroundMuted }}>{t(STATE[state])}</Text>
          </View>
          <SettingGroup title={t("settings.live.title")}>
            <SettingRow label={t("settings.live.title")} inline>
              <Switch label={t("settings.live.title")} value={draft.enabled} onValueChange={(v) => patch({ enabled: v })} />
            </SettingRow>
          </SettingGroup>
          <SettingGroup title={t("settings.live.step1")}>
            <SettingRow label={t("settings.live.payloadUrl")} error={errors.publicUrl ?? (check && !check.ok ? check.error : null)}
              trailing={check && !check.ok && check.fix ? <Btn kind="secondary" label={t("settings.live.addPath")} a11y={t("settings.live.addPathA11y")} onPress={() => { patch({ publicUrl: check.fix! }); setNonce((n) => n + 1); }} /> : null}>
              <SettingInput label={t("settings.live.payloadUrl")} mono value={draft.publicUrl} resetKey={`u${nonce}`} placeholder={EXAMPLE_URL(draft.path)} invalid={!!(errors.publicUrl || (check && !check.ok))} onChangeText={(v) => patch({ publicUrl: v.trim() })} />
            </SettingRow>
          </SettingGroup>
          <SettingGroup title={t("settings.live.step2")}>
            <SettingRow label={t("settings.live.secret")} error={errors.secret}>
              <SettingInput label={t("settings.live.secret")} value={draft.secret} resetKey={`s${nonce}`} secure placeholder={t("settings.live.secretPlaceholder")} invalid={!!errors.secret} onChangeText={(v) => patch({ secret: v.trim() })} />
            </SettingRow>
            <SettingRow label={t("settings.live.secretActions")} note={sureNote}>{secretActions}</SettingRow>
          </SettingGroup>
          <SettingGroup title={t("settings.live.step3")}>
            {data.settings.repos.map((repo) => {
              const url = stored.publicUrl;
              const command = noSetup ? null : webhookSetupCommand(repo, url, stored.secret);
              return (
                <SettingRow key={repo} label={repo} note={noSetup ? note(noSetup) : null}>
                  <View style={{ alignItems: "flex-start", gap: space[1] + optical }}>
                    {!noSetup ? <Text selectable style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontFamily: MONO }}>{t("settings.live.destination", { url })}</Text> : null}
                    <Btn kind="secondary" label={t("settings.live.copyCommand")} a11y={t("settings.live.copyCommandA11y", { repo })} disabled={!command} onPress={() => command && copy(command)} />
                  </View>
                </SettingRow>
              );
            })}
          </SettingGroup>
          <SettingGroup title={t("settings.live.step4")}>
            <SettingRow label={t("settings.live.status")}>
              <Text style={{ flexShrink: 1, fontSize: type.body.fontSize, color: bad ? c.statusDanger : c.foregroundMuted }}>{firstDelivery}</Text>
            </SettingRow>
            {stored.enabled && s?.error ? (
              <SettingRow label={t("settings.live.port")}><Btn kind="secondary" label={t("settings.live.changePort")} a11y={t("settings.live.changePortA11y")} onPress={() => setAdvanced(true)} /></SettingRow>
            ) : null}
            {rejected && !s?.error ? (
              <SettingRow label={t("settings.live.secret")} note={sureNote}>{secretActions}</SettingRow>
            ) : null}
          </SettingGroup>
          <SettingGroup title={t("settings.live.advanced")} aside={<Btn kind="quiet" iconRight={advanced ? "ChevronUp" : "ChevronDown"} label={advanced ? t("common.hide") : t("common.show")} a11y={advanced ? t("settings.live.hideAdvanced") : t("settings.live.showAdvanced")} onPress={() => setAdvanced((a) => !a)} />}>
            {advanced ? [
              <SettingRow key="host" label={t("settings.live.listenAddress")} error={errors.host}>
                <SettingInput label={t("settings.live.listenAddress")} value={draft.host} resetKey={`h${nonce}`} placeholder="127.0.0.1" invalid={!!errors.host} onChangeText={(v) => patch({ host: v })} />
              </SettingRow>,
              <SettingRow key="port" label={t("settings.live.port")} error={errors.port}>
                <SettingInput label={t("settings.live.port")} value={String(draft.port)} resetKey={`p${nonce}`} placeholder="8787" invalid={!!errors.port} onChangeText={(v) => patch({ port: Number(v) || 0 })} />
              </SettingRow>,
              <SettingRow key="path" label={t("settings.live.path")} error={errors.path}>
                <SettingInput label={t("settings.live.path")} value={draft.path} resetKey={`a${nonce}`} placeholder={EXAMPLE_PATH} invalid={!!errors.path} onChangeText={(v) => patch({ path: v })} />
              </SettingRow>,
            ] : <SettingRow label={t("settings.live.listener")}><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{`${draft.host}:${draft.port}${draft.path}`}</Text></SettingRow>}
          </SettingGroup>
        </View>
      </ScrollView>
      <View style={{ borderTopWidth: 1, borderColor: c.border, backgroundColor: c.surface1, paddingHorizontal: pad, paddingVertical: space[3] }}>
        <View style={{ width: "100%", maxWidth: contentWidth.panel, alignSelf: "center", flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <View style={{ flex: 1, minWidth: 0 }}>{saveError ? <InlineError text={saveError} /> : null}</View>
          <Btn kind="quiet" label={t("common.discard")} a11y={t("settings.live.discardA11y")} disabled={!dirty || mut.isPending} onPress={discard} />
          <Btn kind="accent" label={mut.isPending ? t("common.saving") : saved ? t("common.saved") : t("common.save")} icon={mut.isPending ? undefined : saved ? "Check" : undefined} a11y={t("settings.live.saveA11y")} disabled={!dirty || mut.isPending} onPress={submit} />
        </View>
      </View>
    </View>
  );
}
