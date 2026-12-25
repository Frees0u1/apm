import { useRpc } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { workHandback, workHandbackCheck, type HandbackCheck } from "../shared/contracts";
import { useT } from "./i18n";
import { Btn, Chip, INPUT_FONT_COMPACT, InlineError, msg, Press, Sheet, useUi } from "./kit";
import { optical, radius, space, type } from "./tokens";

export type HandBackTarget = { repo: string; number: number; kind: "issue" | "pr" };

// Hand a Manual item back to APM (docs/board.md). With an engine on this host the check reads the sessions that could
// continue and what the PR lacks, and a sheet asks which agent continues (none is fine). With no engine on this host there
// is nothing to check: `onFallback` removes the Manual label as before, with one click.
export function useHandBack({ onFallback }: { onFallback(target: HandBackTarget): void }) {
  const toast = useToast();
  const t = useT();
  const check = useRpc(workHandbackCheck);
  const [checking, setChecking] = useState(false);
  const [open, setOpen] = useState<{ target: HandBackTarget; check: HandbackCheck } | null>(null);
  const begin = (target: HandBackTarget) => {
    if (checking) return;
    setChecking(true);
    check({ repo: target.repo, number: target.number }).then(
      (r) => {
        setChecking(false);
        if (r.engine) setOpen({ target, check: r });
        else onFallback(target);
      },
      (e) => { setChecking(false); toast.error(t("review.handBack.checkFailed", { n: target.number, error: msg(e) })); },
    );
  };
  // After a refused write the facts may have changed since the check: read them again, so the Missing list and the button match.
  const refresh = (target: HandBackTarget) => void check({ repo: target.repo, number: target.number }).then((r) => { if (r.engine) setOpen((o) => (o && o.target.number === target.number && o.target.repo === target.repo ? { target, check: r } : o)); }, () => undefined);
  const sheet = <HandBackSheet state={open} onClose={() => setOpen(null)} onRefresh={refresh} />;
  return { begin, checking, sheet };
}

// The agent is optional: an empty field and no chip hands back with no agent. A refusal keeps the sheet open and the item Manual.
// The body mounts only while a target is set and remounts per target, so each open starts with an empty form.
// The field is uncontrolled and remounted by `resets` when a chip fills it (see Multiline in TaskBoard.tsx for why).
function HandBackSheet({ state, onClose, onRefresh }: { state: { target: HandBackTarget; check: HandbackCheck } | null; onClose(): void; onRefresh(target: HandBackTarget): void }) {
  return state ? <HandBackBody key={`${state.target.repo}#${state.target.number}`} state={state} onClose={onClose} onRefresh={onRefresh} /> : null;
}

function HandBackBody({ state, onClose, onRefresh }: { state: { target: HandBackTarget; check: HandbackCheck }; onClose(): void; onRefresh(target: HandBackTarget): void }) {
  const { c, compact } = useUi();
  const toast = useToast();
  const t = useT();
  const qc = useQueryClient();
  const write = useRpc(workHandback);
  const [agent, setAgent] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resets, setResets] = useState(0);
  const { target, check } = state;
  const problems = [...check.refused, ...check.state.problems];
  const missing = check.missing;
  const go = () => {
    if (busy || problems.length) return;
    setBusy(true);
    setError(null);
    // No optimistic overlay: the write only queues the request, and the engine can still refuse the agent at its next tick,
    // so the card shows Manual until the server stops saying so.
    write({ repo: target.repo, number: target.number, agent: agent.trim() || undefined, anyway: missing.length > 0 }).then(
      (r) => {
        setBusy(false);
        toast.show((r as { message?: string }).message || t("review.handBack.done", { n: target.number }), { variant: "success" });
        void qc.invalidateQueries({ queryKey: ["apm", "issues"] });
        void qc.invalidateQueries({ queryKey: ["apm", "prs"] });
        onClose();
      },
      (e) => { setBusy(false); setError(msg(e)); onRefresh(target); },
    );
  };
  const pick = (agentId: string) => { setAgent(agent === agentId ? "" : agentId); setResets((n) => n + 1); };
  const label = busy ? t("review.handBack.busy") : missing.length ? t("review.handBack.anyway") : t("review.handBack.action");
  return (
    <Sheet title={t("review.handBack.title", { n: target.number })} open onOpenChange={(o) => { if (!o && !busy) onClose(); }} contentContainerStyle={{ gap: space[4] }}>
      {problems.map((p) => <InlineError key={p} text={p} />)}
      {missing.length ? (
        <View style={{ gap: space[1] }}>
          <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foreground }}>{t("review.handBack.missing")}</Text>
          {missing.map((m) => <Text key={m} style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted }}>{m}</Text>)}
        </View>
      ) : null}
      <View style={{ gap: space[1] + optical, alignSelf: "stretch" }}>
        <Text style={{ fontSize: type.body.fontSize, fontWeight: "500", color: c.foreground }}>{t("review.handBack.agentId")}</Text>
        {check.suggestions.length ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
            {check.suggestions.map((s) => (
              <Press key={s.agentId} accessibilityRole="button" accessibilityLabel={t("review.handBack.agent", { name: s.title ?? s.agentId })} accessibilityState={{ selected: agent === s.agentId }} hover={false} onPress={() => pick(s.agentId)}>
                <Chip label={s.title ?? s.agentId} selected={agent === s.agentId} />
              </Press>
            ))}
          </View>
        ) : null}
        <TextInput key={resets} defaultValue={agent} onChangeText={setAgent} accessibilityLabel={t("review.handBack.agentId")} placeholder={t("common.optional")} autoCapitalize="none" autoCorrect={false}
          style={{ padding: space[3], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize }} />
      </View>
      {error ? <InlineError text={error} /> : null}
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
        <Btn kind="secondary" label={t("common.cancel")} a11y={t("common.cancel")} disabled={busy} onPress={onClose} />
        <Btn kind={missing.length ? "warning" : "accent"} label={label} a11y={t("review.handBack.a11y", { label, n: target.number })} disabled={busy || problems.length > 0} onPress={go} />
      </View>
    </Sheet>
  );
}
