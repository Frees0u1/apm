import { useRpc } from "@getpaseo/plugin/client";
import { TextInput, type ToastApi } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { runWorkControls, workClose, workPause, workResume, type RuntimeEntry } from "../shared/contracts";
import type { Act } from "./act";
import { Btn, INPUT_FONT_COMPACT, InlineError, msg, Sheet, useUi } from "./kit";
import { optical, radius, space, type } from "./tokens";

// The task brief's controls for the run's issue: Resume when its work is paused, Pause while the run is live, and Close with a reason.
export function RunWorkButtons({ repo, issue, state, runtime, a, toast, onClose }: {
  repo: string; issue: number | null; state: string; runtime: RuntimeEntry[] | null; a: Act; toast: ToastApi; onClose(): void;
}) {
  const pause = useRpc(workPause);
  const resume = useRpc(workResume);
  const [closing, setClosing] = useState<{ repo: string; issue: number } | null>(null);
  const controls = runWorkControls(runtime, issue ?? 0, state);
  const go = (what: typeof pause | typeof resume, n: number) => void a.act(`w:${n}`, () => what({ repo, issue: n })).then((ok) => ok && onClose());
  return (
    <>
      {issue !== null && controls.resume ? <Btn kind="secondary" label="Resume" a11y={`Resume #${issue}`} disabled={!!a.busy} onPress={() => go(resume, issue)} /> : null}
      {issue !== null && controls.pause ? <Btn kind="quiet" label="Pause" a11y={`Pause #${issue}`} disabled={!!a.busy} onPress={() => go(pause, issue)} /> : null}
      {issue !== null && controls.close ? <Btn kind="quiet" label="Close" a11y={`Close #${issue}`} disabled={!!a.busy} onPress={() => setClosing({ repo, issue })} /> : null}
      <CloseWorkDialog target={closing} onClose={() => setClosing(null)} onDone={(m) => { toast.show(m, { variant: "success" }); onClose(); }} />
    </>
  );
}

// Close is for good (the PR closes, its branch goes, the issue closes), so it asks for a reason and stays disabled until one is typed.
// The field is uncontrolled and remounted by `resets` (see Multiline in TaskBoard.tsx for why).
export function CloseWorkDialog({ target, onClose, onDone }: {
  target: { repo: string; issue: number } | null; onClose(): void; onDone(message: string): void;
}) {
  const { c, compact } = useUi();
  const close = useRpc(workClose);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resets, setResets] = useState(0);
  const key = target ? `${target.repo}#${target.issue}` : null;
  const [seen, setSeen] = useState(key);
  if (seen !== key) {
    setSeen(key);
    setReason(""); setBusy(false); setError(null);
    setResets((n) => n + 1);
  }
  const ready = reason.trim().length > 0;
  const go = () => {
    if (!target || !ready || busy) return;
    setBusy(true);
    setError(null);
    close({ repo: target.repo, issue: target.issue, reason: reason.trim() }).then(
      (r) => { setBusy(false); onDone((r as { message?: string }).message || `Closing #${target.issue}`); onClose(); },
      (e) => { setBusy(false); setError(msg(e)); },
    );
  };
  return (
    <Sheet title={target ? `Close #${target.issue}` : "Close"} open={!!target} onOpenChange={(o) => { if (!o && !busy) onClose(); }} contentContainerStyle={{ gap: space[4] }}>
      <View style={{ gap: space[1] + optical, alignSelf: "stretch" }}>
        <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foreground }}>Reason</Text>
        <TextInput key={resets} multiline onChangeText={setReason} scrollEnabled accessibilityLabel="Reason" textAlignVertical="top" autoFocus
          style={{ minHeight: 88, padding: space[3], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize }} />
      </View>
      {error ? <InlineError text={error} /> : null}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
        <Btn kind="secondary" label="Cancel" a11y="Cancel" disabled={busy} onPress={onClose} />
        <Btn kind="danger" label={busy ? "Closing…" : target ? `Close #${target.issue} for good` : "Close"} a11y={target ? `Close #${target.issue} for good` : "Close"} disabled={!ready || busy} onPress={go} />
      </View>
    </Sheet>
  );
}
