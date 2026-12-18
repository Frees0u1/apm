import { useRpc } from "@getpaseo/plugin/client";
import { copyText, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  changedLiveUpdates, checkPayloadUrl, liveUpdatesDraft, liveUpdatesState, settingsSchema, webhookNewSecret, webhookSetupCommand, webhookStatus, withLiveUpdates,
  type LiveUpdatesDraft, type Settings,
} from "../shared/contracts";
import { age } from "./format";
import type { ConfigData } from "./login";
import { Btn, InlineError, MONO, msg, SettingGroup, SettingInput, SettingRow, Switch, useUi } from "./kit";
import { optical, space, type } from "./tokens";

const FIELDS = ["host", "port", "path", "secret", "publicUrl"] as const;
type Errors = Partial<Record<(typeof FIELDS)[number], string>>;

// The webhook status the Live updates row and flow read (the same query as Recent activity and the toolbar).
export function useWebhookStatus() {
  const read = useRpc(webhookStatus);
  return useQuery({ queryKey: ["apm", "webhook-status"], queryFn: () => read({}), refetchInterval: 5_000 });
}

// The Live updates row of Settings → Board: the state in words and its one action (docs/board.md "Live updates").
export function LiveUpdatesRow({ webhook, onOpen }: { webhook: Settings["webhook"]; onOpen(): void }) {
  const { c } = useUi();
  const q = useWebhookStatus();
  const { state, action } = liveUpdatesState(webhook, q.data);
  return (
    <SettingRow label="Live updates" trailing={<Btn kind="secondary" label={action} a11y={`${action} live updates`} onPress={onOpen} />}>
      <Text style={{ flexShrink: 1, fontSize: type.body.fontSize, color: state === "Needs repair" ? c.statusDanger : c.foregroundMuted }}>{state}</Text>
    </SettingRow>
  );
}

// Live updates (docs/design.md 2.4.2): one flow to connect or repair GitHub webhooks. It saves only the Live updates webhook keys, onto the
// latest stored settings, so a Board form draft and every other key stay as they are. A save error shows beside this flow's own Save.
export function LiveUpdatesFlow({ data, pad, onBack }: { data: ConfigData; pad: number; onBack(): void }) {
  const { c } = useUi();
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
  const [sure, setSure] = useState(false);
  const patch = (p: Partial<LiveUpdatesDraft>) => { setDraft((d) => ({ ...d, ...p })); setSaveError(null); };
  const copy = (text: string) => void copyText(text).then(() => toast.show("Copied"), () => toast.error("Couldn't copy"));
  const changes = changedLiveUpdates(base, draft);
  const dirty = Object.keys(changes).length > 0;
  const check = draft.publicUrl ? checkPayloadUrl(draft.publicUrl, draft.path) : null;
  const s = status.data;
  const rejected = !!s && s.lastRejected !== null && s.lastRejected > (s.lastDelivery ?? 0);
  const { state } = liveUpdatesState(stored, s);

  const generate = useMutation({
    mutationFn: () => newSecret({}),
    onSuccess: ({ secret }) => { patch({ secret }); setNonce((n) => n + 1); setSure(false); },
    onError: (e) => toast.error(`Couldn't generate a secret. ${msg(e)}`),
  });
  const mut = useMutation({
    mutationFn: (next: Settings) => data.save(next),
    // Show what was stored (host and path are trimmed on save), so the flow is clean again and Save reads Saved.
    onSuccess: async (_, next) => {
      const now = liveUpdatesDraft(next.webhook);
      setBase(now); setDraft(now); setNonce((n) => n + 1); setErrors({}); await qc.invalidateQueries({ queryKey: ["apm", "webhook-status"] }); toast.show("Live updates saved", { variant: "success" }); },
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
      if (!Object.keys(next).length) return setSaveError(parsed.error.issues[0]?.message ?? "Check the settings");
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
  const discard = () => { const now = liveUpdatesDraft(stored); setBase(now); setDraft(now); setErrors({}); setSaveError(null); setSure(false); setNonce((n) => n + 1); mut.reset(); };

  const note = (t: string) => <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{t}</Text>;
  const secretActions = (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
      <Btn kind={sure ? "warning" : "secondary"} label={generate.isPending ? "Generating…" : sure ? "Replace secret" : stored.secret ? "Replace" : "Generate"} a11y={sure ? "Replace the saved secret with a new one" : "Generate a new secret"} disabled={generate.isPending}
        onPress={() => { if (stored.secret && !sure) return setSure(true); generate.mutate(); }} />
      {sure ? <Btn kind="quiet" label="Cancel" a11y="Keep the saved secret" onPress={() => setSure(false)} /> : null}
      <Btn kind="secondary" label="Copy" a11y="Copy the secret" disabled={!draft.secret} onPress={() => copy(draft.secret)} />
    </View>
  );
  const sureNote = sure ? note("Change the secret of the existing GitHub webhook too, or its deliveries get 401. Run the command in step 3 again after saving.") : null;
  const storedUrl = stored.publicUrl ? checkPayloadUrl(stored.publicUrl, stored.path) : null;
  const noSetup = !stored.publicUrl ? "Save the Payload URL first" : storedUrl && !storedUrl.ok ? `The saved Payload URL is not complete. ${storedUrl.error}` : !stored.secret ? "Save a secret first" : dirty ? "Save your changes first" : null;
  const saved = mut.isSuccess && !dirty;
  const firstDelivery = !stored.enabled ? "Live updates are off"
    : !s ? "…"
    : s.error ? s.error
    : !s.listening ? "Not listening"
    : rejected ? "GitHub deliveries are refused with 401: the GitHub webhook signs with another secret"
    : s.lastDelivery !== null ? `Receiving · last delivery ${age(new Date(s.lastDelivery).toISOString())} ago`
    : "Waiting for the first delivery";
  const bad = !!stored.enabled && !!s && (!!s.error || !s.listening || rejected);

  return (
    <View style={{ flex: 1 }}>
      <ScrollView keyboardShouldPersistTaps="handled" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: space[2], paddingBottom: space[7] }}>
        <View style={{ width: "100%", maxWidth: 760, alignSelf: "center", gap: space[6] }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space[3] }}>
            <Btn kind="quiet" icon="ChevronLeft" label="Settings" a11y="Back to Settings" onPress={onBack} />
            <Text accessibilityRole="header" style={{ flex: 1, fontSize: type.heading.fontSize, lineHeight: type.heading.lineHeight, fontWeight: type.heading.fontWeight, color: c.foreground }}>Live updates</Text>
            <Text style={{ fontSize: type.body.fontSize, color: state === "Needs repair" ? c.statusDanger : c.foregroundMuted }}>{state}</Text>
          </View>
          <SettingGroup title="Live updates">
            <SettingRow label="Live updates" inline>
              <Switch label="Live updates" value={draft.enabled} onValueChange={(v) => patch({ enabled: v })} />
            </SettingRow>
          </SettingGroup>
          <SettingGroup title="1 · Reach this machine">
            <SettingRow label="Payload URL" error={errors.publicUrl ?? (check && !check.ok ? check.error : null)}
              trailing={check && !check.ok && check.fix ? <Btn kind="secondary" label="Add the path" a11y="Add the listener path to the Payload URL" onPress={() => { patch({ publicUrl: check.fix! }); setNonce((n) => n + 1); }} /> : null}>
              <SettingInput label="Payload URL" mono value={draft.publicUrl} resetKey={`u${nonce}`} placeholder={`https://proxy.example.com${draft.path}`} invalid={!!(errors.publicUrl || (check && !check.ok))} onChangeText={(v) => patch({ publicUrl: v.trim() })} />
            </SettingRow>
          </SettingGroup>
          <SettingGroup title="2 · Secret">
            <SettingRow label="Secret" error={errors.secret}>
              <SettingInput label="Secret" value={draft.secret} resetKey={`s${nonce}`} secure placeholder="The same secret you give GitHub" invalid={!!errors.secret} onChangeText={(v) => patch({ secret: v.trim() })} />
            </SettingRow>
            <SettingRow label="Secret actions" note={sureNote}>{secretActions}</SettingRow>
          </SettingGroup>
          <SettingGroup title="3 · GitHub webhook">
            {data.settings.repos.map((repo) => {
              const url = stored.publicUrl;
              const command = noSetup ? null : webhookSetupCommand(repo, url, stored.secret);
              return (
                <SettingRow key={repo} label={repo} note={noSetup ? note(noSetup) : null}>
                  <View style={{ alignItems: "flex-start", gap: space[1] + optical }}>
                    {!noSetup ? <Text selectable style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontFamily: MONO }}>{`Destination ${url}`}</Text> : null}
                    <Btn kind="secondary" label="Copy command" a11y={`Copy the command that creates or updates the GitHub webhook of ${repo}`} disabled={!command} onPress={() => command && copy(command)} />
                  </View>
                </SettingRow>
              );
            })}
          </SettingGroup>
          <SettingGroup title="4 · First delivery">
            <SettingRow label="Status">
              <Text style={{ flexShrink: 1, fontSize: type.body.fontSize, color: bad ? c.statusDanger : c.foregroundMuted }}>{firstDelivery}</Text>
            </SettingRow>
            {stored.enabled && s?.error ? (
              <SettingRow label="Port"><Btn kind="secondary" label="Change port" a11y="Open Advanced to change the port" onPress={() => setAdvanced(true)} /></SettingRow>
            ) : null}
            {rejected && !s?.error ? (
              <SettingRow label="Secret" note={sureNote}>{secretActions}</SettingRow>
            ) : null}
          </SettingGroup>
          <SettingGroup title="Advanced" aside={<Btn kind="quiet" iconRight={advanced ? "ChevronUp" : "ChevronDown"} label={advanced ? "Hide" : "Show"} a11y={advanced ? "Hide Advanced" : "Show Advanced"} onPress={() => setAdvanced((a) => !a)} />}>
            {advanced ? [
              <SettingRow key="host" label="Listen address" error={errors.host}>
                <SettingInput label="Listen address" value={draft.host} resetKey={`h${nonce}`} placeholder="127.0.0.1" invalid={!!errors.host} onChangeText={(v) => patch({ host: v })} />
              </SettingRow>,
              <SettingRow key="port" label="Port" error={errors.port}>
                <SettingInput label="Port" value={String(draft.port)} resetKey={`p${nonce}`} placeholder="8787" invalid={!!errors.port} onChangeText={(v) => patch({ port: Number(v) || 0 })} />
              </SettingRow>,
              <SettingRow key="path" label="Path" error={errors.path}>
                <SettingInput label="Path" value={draft.path} resetKey={`a${nonce}`} placeholder="/apm/webhook" invalid={!!errors.path} onChangeText={(v) => patch({ path: v })} />
              </SettingRow>,
            ] : <SettingRow label="Listener"><Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{`${draft.host}:${draft.port}${draft.path}`}</Text></SettingRow>}
          </SettingGroup>
        </View>
      </ScrollView>
      <View style={{ borderTopWidth: 1, borderColor: c.border, backgroundColor: c.surface1, paddingHorizontal: pad, paddingVertical: space[3] }}>
        <View style={{ width: "100%", maxWidth: 760, alignSelf: "center", flexDirection: "row", alignItems: "center", gap: space[2] }}>
          <View style={{ flex: 1, minWidth: 0 }}>{saveError ? <InlineError text={saveError} /> : null}</View>
          <Btn kind="quiet" label="Discard" a11y="Discard the Live updates changes" disabled={!dirty || mut.isPending} onPress={discard} />
          <Btn kind="accent" label={mut.isPending ? "Saving" : saved ? "Saved" : "Save"} icon={mut.isPending ? undefined : saved ? "Check" : undefined} a11y="Save Live updates" disabled={!dirty || mut.isPending} onPress={submit} />
        </View>
      </View>
    </View>
  );
}
