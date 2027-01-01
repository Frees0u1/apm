// The Decisions section of the Machine page (docs/board.md, Machine page): each machine decision one time, with the same card
// as a repository decision (client/NeedsYou.tsx DecisionCard). The answer goes to `apm.machine.decide` with the machine
// decision key and settles the card in every repository that holds it. It hides the card and lowers the toolbar badge at once
// (client/answered.ts); a refusal brings the card back with its message under it.
import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Text, View } from "react-native";
import { machineDecide, machineDiscuss } from "../shared/contracts";
import { useAct } from "./act";
import { answered } from "./answered";
import { useT } from "./i18n";
import { useMachine } from "./MachineContext";
import { machineRefusal } from "./machine-decide";
import { CATEGORY_TAG, type EntryForm } from "./needs-you";
import { DecisionCard, type CardEnv, type IntakeState } from "./NeedsYou";
import { Group, Meta } from "./panel-kit";
import { InlineError, useUi } from "./kit";
import { space, type } from "./tokens";
import { useConfirm } from "./useConfirm";
import { useNow } from "./useNow";

// The `repo` of a machine card env: no repository RPC reads it (the machine `decide` and `discuss` ignore it); it only keys the
// busy flag and the armed confirmation.
const MACHINE_REPO = "machine";
const none = () => {};

export function MachineDecisions({ openAgent }: { openAgent?: (agentId: string) => void }) {
  const { c } = useUi();
  const t = useT();
  const toast = useToast();
  const a = useAct(toast);
  const { feed } = useMachine();
  const decideMachine = useRpc(machineDecide);
  const discussMachine = useRpc(machineDiscuss);
  const now = useNow(1000);
  useSyncExternalStore(answered.subscribe, answered.version);
  const confirm = useConfirm(null);
  const confirmDrop = useConfirm(null);
  const confirmClose = useConfirm(null);
  const [openDetails, setOpenDetails] = useState<Record<string, boolean>>({});
  const [noteFor, setNoteFor] = useState<{ key: string; option: string } | null>(null);
  const [note, setNote] = useState("");
  const [patterns, setPatterns] = useState<Record<string, { base: string; text: string }>>({});
  const [discussErrors, setDiscussErrors] = useState<Record<string, string>>({});
  const [qSel, setQSel] = useState<Record<string, Record<string, string[]>>>({});
  const [qText, setQText] = useState<Record<string, Record<string, string>>>({});
  const [qReset, setQReset] = useState<Record<string, Record<string, number>>>({});
  const [intake, setIntake] = useState<Record<string, IntakeState>>({});
  const [entryForms, setEntryForms] = useState<Record<string, EntryForm>>({});
  const decisions = feed?.decisions ?? [];
  if (!decisions.length) return <Meta text={t("shell.machine.decisionsEmpty")} />;

  // The cards of the machine page answer by machine decision key, never by repository and id.
  const send = (_repo: string, key: string, fn: () => Promise<{ message?: string }>, done?: string) => {
    const id = answered.answerMachine(key);
    return a.act(`${MACHINE_REPO}:${key}`, fn, done, (m) => { answered.drop(id); answered.failMachine(key, m); });
  };
  const failure = (_repo: string, key: string) => { const m = answered.failureMachine(key); return m ? <InlineError text={t("needsYou.notSent", { reason: m })} /> : null; };
  const strong = (text: string) => <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{text}</Text>;
  const actions = (children: ReactNode) => <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], paddingLeft: space[7] - space[1] }}>{children}</View>;
  const shared = {
    // The card calls `decide({ repo, id, ... })`; the machine answer needs the key of the card it came from, so each card gets its own adapter.
    // The decision card's own `discuss` is replaced per card below, by the adapter that sends the machine decision key.
    discuss: (async () => { throw new Error("no repository"); }) as CardEnv["discuss"],
    discussCard: (async () => { throw new Error("no repository"); }) as CardEnv["discussCard"],
    respond: (async () => { throw new Error("no repository"); }) as CardEnv["respond"],
    now, busy: a.busy, a, locked: false, repo: MACHINE_REPO, canOpenReview: () => false, onOpenReview: none, openFollowUp: none,
    send, failure, strong, actions,
    qSel, setQSel, qText, setQText, qReset, setQReset, intake, setIntakeOf: (key: string, patch: Partial<IntakeState> | null) => setIntake((prev) => {
      const next = { ...prev };
      if (patch === null) delete next[key];
      else next[key] = { ...(prev[key] ?? { form: null, full: false, title: "", labels: "", body: "", note: "", seed: "" }), ...patch };
      return next;
    }),
    confirm, entryForms, setEntryForms, openDetails, setOpenDetails, confirmDrop, confirmClose,
    discussErrors, setDiscussErrors, clearDiscussError: (k: string) => setDiscussErrors((prev) => { if (!(k in prev)) return prev; const next = { ...prev }; delete next[k]; return next; }),
    noteFor, setNoteFor, note, setNote, patterns, setPatterns,
  };
  return (
    <Group>
      {decisions.map((m, i) => {
        const decide = (async (input: { option: string; note?: string; pattern?: string }) => {
          const r = await decideMachine({ key: m.key, option: input.option, ...(input.note ? { note: input.note } : {}), ...(input.pattern ? { pattern: input.pattern } : {}) });
          const refusal = machineRefusal(r, t("shell.machine.decisionRefused"));
          if (refusal) throw new Error(refusal);
          return { ok: true as const, message: "" };
        }) as unknown as CardEnv["decide"];
        const discuss = (async () => {
          const r = await discussMachine({ key: m.key });
          return { ok: true as const, agentId: r.agentId };
        }) as unknown as CardEnv["discuss"];
        const env: CardEnv = {
          ...shared, openAgent, decide, discuss, cardKey: m.key, itemKey: m.key, kind: "decision", tag: t(CATEGORY_TAG.run), first: i === 0, status: undefined,
          // The repositories that hold the card, so the maintainer sees where the answer lands.
          tagged: (meta: string) => [m.repos.map((r) => r.repo).join(", "), meta].filter(Boolean).join(" · "),
        };
        return <DecisionCard key={m.key} p={env} d={m.decision} />;
      })}
    </Group>
  );
}
