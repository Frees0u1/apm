// Needs you (docs/design.md 9.3.1): the cards at the top of the For you tab. It reads nothing itself: the For you tab hands it
// the server's Needs you model per repository (`apm.for-you`, with the answered cards left out), and every action is an
// RPC that names the card's own repository. The items, their order and their categories are the server's.
import { useRpc } from "@getpaseo/plugin/client";
import { answered } from "./answered";
import { copyText, Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { cssEscaper, refocusIfLost, type FocusDoc } from "./focus-opener";
import { useKept } from "./kept";
import { Platform, Text, View } from "react-native";
import { actorText, age, ago, decideRpc, discussDecision, holdMeta, holdTitle, permissionMatch, permissionRespond, PERMISSION_DECISIONS, prCardMeta, refText, type PermissionDecision } from "../shared/contracts";
import type { ForYouItem, SupervisorCardStatus, SupervisorHandled } from "../shared/panel.ts";
import { useAct, type Act } from "./act";
import { getLanguage, useT, type MessageKey, type Translate, type Translator } from "./i18n";
import { FeedRetry } from "./FeedGate";
import { OldDataMark } from "./OldDataMark";
import { mergeGates } from "./feed-gate";
import { actionsLocked, CATEGORY_TAG, entryFormOf, entryMatchKey, entryRespondFields, entryRoles, entrySaveReady, filterNeeds, hideNoteForMark, needsFilter, patchEntryForm, showLegacySupervisorNote, SUPERVISOR_STATUS_TAG, sumCounts, supervisorTagLabel, type EntryForm, type EntryMatch, type NeedsFilter } from "./needs-you";
import { Chip as ChoiceChip } from "./PermissionSettings";
import { createRequestGuard } from "./requestGuard";
import { useMarkSeen } from "./FollowUps";
import { statusText } from "./follow-ups";
import type { ForYouShown } from "./RepoEngines";
import { Group, Meta, Row, Title } from "./panel-kit";
import { Btn, Chip, IconButton, INPUT_FONT_COMPACT, InlineError, MONO, Press, SettingInput, Skeleton, useUi } from "./kit";
import { confirmKey, isArmed } from "./confirmKey";
import { intakeButtonState } from "./intakeButtons";
import { ChoiceBubbles, RecommendedMark } from "./ChoiceBubbles";
import { allowsText, choiceDecideInput, choiceLetters, clearsNote, decisionFactLines, decisionOptionParts, decisionQuestion, decisionTitleText, displayOptionLabel, groupDecisionOptions, usesChoiceBubbles, ruleGapDecideInput, ruleGapDraft, type OptionPart } from "./recommendation";
import { optical, radius, space, type } from "./tokens";
import { useConfirm } from "./useConfirm";
import { useNow } from "./useNow";
import { FollowUpMissingCard } from "./FollowUpMissingCard";

type Confirmer = ReturnType<typeof useConfirm>;

// Card titles per decision kind (an ask is titled by its worker in the card); the question stays as the body sentence.
const KIND_TITLES: Record<string, MessageKey> = { "implementer-handoff": "needsYou.kind.implementerHandoff", stalled: "needsYou.kind.stalled", quota: "needsYou.kind.quota", "quota-handoff": "needsYou.kind.quotaHandoff", "rule-gap": "needsYou.kind.ruleGap", "host-fault": "needsYou.kind.hostFault" };

// `seed`: the draft the edit form started from; the form is stale when the card's draft is no longer that one.
type IntakeState = { form: "edit" | "decline" | null; full: boolean; title: string; labels: string; body: string; note: string; seed: string };
const NO_INTAKE: IntakeState = { form: null, full: false, title: "", labels: "", body: "", note: "", seed: "" };
const draftSeed = (d: { title?: string | null; type?: string | null; labels?: string[]; body?: string | null }) => JSON.stringify([d.title ?? null, d.type ?? null, d.labels ?? [], d.body ?? null]);
// The body shows shortened on the card; a toggle shows all of it.
const BODY_PREVIEW = 280;
// The question of a native ask that carries none and has no subject: also the key of its answer, so it is never translated.
const FALLBACK_QUESTION = "Question";
// The toggle of a long body: its label and accessible name.
const bodyToggle = (full: boolean, t: Translate) => ({
  label: t(full ? "needsYou.intake.showLess" : "needsYou.intake.showAll"),
  a11y: t(full ? "needsYou.intake.showLessBody" : "needsYou.intake.showAllBody"),
});
const labelList = (s: string) => s.split(",").map((l) => l.trim()).filter(Boolean);

// One repository's Needs you model (client/RepoEngines.tsx ForYouContext): `needsYou` is null before the first push,
// `error` is the push's own error, `feedError` why the subscription failed before its first push, `retry` opens it again.
export type NeedsSource = ForYouShown & { repo: string };
type NeedsCard = { src: NeedsSource; it: ForYouItem };

type Ask = Extract<ForYouItem, { kind: "permission" }>["ask"];
type Decision = Extract<ForYouItem, { kind: "decision" }>["decision"];
type Hold = Extract<ForYouItem, { kind: "mergeHold" }>["entry"];
type PrItem = Extract<ForYouItem, { kind: "pr" }>;
type FollowUpItem = Extract<ForYouItem, { kind: "followUp" }>;
type Setter<T> = (next: T | ((prev: T) => T)) => void;
type Rpcs = { decide: ReturnType<typeof useDecideRpc>; discuss: ReturnType<typeof useDiscussRpc>; respond: ReturnType<typeof useRespondRpc> };
const useDecideRpc = () => useRpc(decideRpc);
const useDiscussRpc = () => useRpc(discussDecision);
const useRespondRpc = () => useRpc(permissionRespond);

// What every card gets from NeedsYou. The state lives in NeedsYou, not in the cards: one busy flag turns off the buttons of
// all cards, and what the user typed outlives a tab switch (client/kept.ts). A card reads and writes it through this object.
export type CardEnv = Rpcs & {
  locked: boolean;
  repo: string;
  // The key of the card in the inbox, `repo:item key`: the key of every kept answer and busy flag.
  cardKey: string;
  // The card's category tag (PR, Question, Approval or Run), from the server's category of the item.
  tag: string;
  // The autopilot supervisor status of the card from the server (item.supervisorStatus); absent in idle and copilot mode.
  status?: SupervisorCardStatus;
  first: boolean;
  now: number;
  busy: string | null;
  a: Act;
  openAgent?: (agentId: string) => void;
  canOpenReview(repo: string, pr: number): boolean;
  onOpenReview(repo: string, pr: number): void;
  // Report on a follow-up card: marks the report as read, up to `at` (the card leaves), and opens it in the follow-up list.
  // On kept data it only opens the report: the read is stored when the report is opened on live data.
  openFollowUp(repo: string, id: string, cardKey: string, at: string): void;
  // A card names its repository when the board lists several; every action passes its own repository explicitly.
  tagged(meta: string): string;
  // `done` is the success toast; without it the toast shows the engine's own message.
  send(repo: string, key: string, fn: () => Promise<{ message?: string }>, done?: string): Promise<boolean>;
  failure(repo: string, key: string): ReactNode;
  strong(t: string): ReactNode;
  actions(children: ReactNode): ReactNode;
  qSel: Record<string, Record<string, string[]>>; setQSel: Setter<Record<string, Record<string, string[]>>>;
  qText: Record<string, Record<string, string>>; setQText: Setter<Record<string, Record<string, string>>>;
  qReset: Record<string, Record<string, number>>; setQReset: Setter<Record<string, Record<string, number>>>;
  intake: Record<string, IntakeState>; setIntakeOf(key: string, patch: Partial<IntakeState> | null): void;
  confirm: Confirmer;
  // The open entry editors of permission cards, by card key. It outlives the card, which leaves for a moment while its answer is sent.
  entryForms: Record<string, EntryForm>; setEntryForms: Setter<Record<string, EntryForm>>;
  openDetails: Record<string, boolean>; setOpenDetails: Setter<Record<string, boolean>>;
  confirmDrop: Confirmer;
  confirmClose: Confirmer;
  discussErrors: Record<string, string>; setDiscussErrors: Setter<Record<string, string>>; clearDiscussError(key: string): void;
  noteFor: { key: string; option: string } | null; setNoteFor: Setter<{ key: string; option: string } | null>;
  note: string; setNote: Setter<string>;
  patterns: Record<string, { base: string; text: string }>; setPatterns: Setter<Record<string, { base: string; text: string }>>;
};

// The autopilot supervisor status of a card: a tag with an icon and its label, bordered in its color for the two states
// that need a look. The server derives the state; this only draws it.
function SupervisorStatusTag({ status }: { status: SupervisorCardStatus }) {
  const { c } = useUi();
  const t = useT();
  const look = SUPERVISOR_STATUS_TAG[status.state];
  const color = c[look.tone];
  return (
    <View accessible accessibilityLabel={supervisorTagLabel(status, t)} style={{ flexDirection: "row", alignItems: "center", gap: space[1], borderWidth: 1, borderColor: look.emphasis ? color : "transparent", borderRadius: radius.control, paddingHorizontal: space[1] }}>
      <Icon name={look.icon} size={12} color={color} />
      <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "500", color }}>{t(look.labelKey)}</Text>
    </View>
  );
}

// The Row props of a card's status: the tag beside the category tag, and the accent bar for Escalated and Failed.
function useSupervisorRow(status: SupervisorCardStatus | undefined) {
  const { c } = useUi();
  if (!status) return {};
  const look = SUPERVISOR_STATUS_TAG[status.state];
  return { statusTag: <SupervisorStatusTag status={status} />, accentColor: look.emphasis ? c[look.tone] : undefined };
}

// The note of the status, under the card's title line.
function SupervisorNote({ p }: { p: CardEnv }) {
  return p.status?.note ? <View style={{ paddingLeft: space[7] - space[1] }}><Meta text={p.status.note} /></View> : null;
}

const waitingMeta = (q: Ask, now: number, t: Translator) => [q.provider, q.model, q.at ? t("needsYou.waiting", { age: age(q.at, now, t) }) : null];

// A native question of a worker: one block for each question, with its options and a free-text answer.
function QuestionCard({ p, q }: { p: CardEnv; q: Ask }) {
  const { c, compact } = useUi();
  const t = useT();
  const { repo, busy, qSel, qText, qReset, setQSel, setQText, setQReset } = p;
  const sup = useSupervisorRow(p.status);
  const key = p.cardKey;
  const who = actorText(q.ref, q.role);
  const questions = q.question?.questions?.length
    ? q.question.questions
    : [{ question: q.subject || FALLBACK_QUESTION, header: null, options: [], multiSelect: false, allowFreeText: true }];
  // The fallback question is a data key (kept answers, React keys, the sent answer): its shown text is translated here only.
  const shownQuestion = (text: string) => (text === FALLBACK_QUESTION && !q.subject ? t("needsYou.tag.question") : text);
  const sel = qSel[key] ?? {};
  const txt = qText[key] ?? {};
  const resets = qReset[key] ?? {};
  const answerFor = (prompt: string, multiSelect: boolean) => {
    const picked = sel[prompt] ?? [];
    const custom = (txt[prompt] ?? "").trim();
    if (multiSelect) return [...picked, ...(custom ? [custom] : [])].join(", ");
    return custom || picked[0] || "";
  };
  const built: Record<string, string> = {};
  let ready = true;
  for (const item of questions) {
    const val = answerFor(item.question, item.multiSelect);
    if (!val) ready = false;
    else built[item.question] = val;
  }
  const toggleOption = (prompt: string, label: string, multiSelect: boolean) => {
    setQSel((prev) => {
      const cur = prev[key] ?? {};
      const list = cur[prompt] ?? [];
      const toggled = list.includes(label) ? list.filter((x) => x !== label) : [...list, label];
      const next = multiSelect ? toggled : [label];
      return { ...prev, [key]: { ...cur, [prompt]: next } };
    });
    if (!multiSelect) {
      setQText((prev) => ({ ...prev, [key]: { ...(prev[key] ?? {}), [prompt]: "" } }));
      setQReset((prev) => ({ ...prev, [key]: { ...(prev[key] ?? {}), [prompt]: ((prev[key]?.[prompt] ?? 0) + 1) } }));
    }
  };
  const setCustom = (prompt: string, value: string, multiSelect: boolean) => {
    setQText((prev) => ({ ...prev, [key]: { ...(prev[key] ?? {}), [prompt]: value } }));
    if (!multiSelect && value.trim()) {
      setQSel((prev) => ({ ...prev, [key]: { ...(prev[key] ?? {}), [prompt]: [] } }));
    }
  };
  return (
    <Row first={p.first} icon="CircleHelp" iconColor={c.accent} tag={p.tag} {...sup}
      title={p.strong(t("needsYou.question.asks", { who }))}
      meta={p.tagged(waitingMeta(q, p.now, t).filter(Boolean).join(" · "))}>
      <SupervisorNote p={p} />
      <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
        {q.deliveryError ? (
          <InlineError text={t("needsYou.question.deliveryFailed", { age: ago(q.deliveryError.at, p.now, t), message: q.deliveryError.message })} />
        ) : null}
        {questions.map((item) => {
          const picked = sel[item.question] ?? [];
          const custom = txt[item.question] ?? "";
          return (
            <View key={item.question} style={{ gap: space[1] }}>
              {item.header ? <Meta text={item.header} /> : null}
              <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{shownQuestion(item.question)}</Text>
              {item.options.length ? (
                <View style={{ gap: space[1] }}>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
                    {item.options.map((opt) => {
                      const active = picked.includes(opt.label);
                      return (
                        <Btn key={opt.label} kind={active ? "accent" : "secondary"} label={item.multiSelect ? `${active ? "✓ " : ""}${opt.label}` : opt.label}
                          a11y={t(item.multiSelect ? "needsYou.question.toggle" : "needsYou.question.select", { option: opt.label, question: shownQuestion(item.question) })} disabled={p.locked || !!busy}
                          onPress={() => toggleOption(item.question, opt.label, item.multiSelect)} />
                      );
                    })}
                  </View>
                  {item.options.some((o) => o.description) ? (
                    <View style={{ gap: optical }}>
                      {item.options.filter((o) => o.description).map((o) => (
                        <Meta key={o.label} text={`${o.label}: ${o.description}`} />
                      ))}
                    </View>
                  ) : null}
                </View>
              ) : null}
              {item.allowFreeText !== false ? (
                <TextInput
                  key={`${key}:${item.question}:${resets[item.question] ?? 0}`}
                  defaultValue={custom}
                  onChangeText={(v: string) => setCustom(item.question, v, item.multiSelect)}
                  accessibilityLabel={t("needsYou.question.customAnswer", { question: shownQuestion(item.question) })}
                  placeholder={t(item.multiSelect ? "needsYou.question.addCustom" : "needsYou.question.orCustom")}
                  style={{ paddingHorizontal: space[2] + optical, paddingVertical: space[2], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize }}
                />
              ) : null}
            </View>
          );
        })}
      </View>
      {p.failure(repo, key)}
      {p.actions(<>
        <Btn kind="accent" label={t(q.deliveryError ? "needsYou.question.retrySend" : "needsYou.question.send")} a11y={t("needsYou.question.sendA11y", { who })} disabled={p.locked || !!busy || !ready}
          onPress={() => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "answer", answers: built }), t("needsYou.question.sent")).then((ok) => {
            if (ok) {
              setQSel((prev) => { const next = { ...prev }; delete next[key]; return next; });
              setQText((prev) => { const next = { ...prev }; delete next[key]; return next; });
            }
          })} />
        {q.agentId && p.openAgent ? <Btn kind="quiet" label={t("needsYou.openChat")} a11y={t("needsYou.openChatFor", { name: who })} onPress={() => p.openAgent!(q.agentId!)} /> : null}
      </>)}
    </Row>
  );
}

// The buttons of a held issue filing: File, Edit and Decline; the edit form's File edited and Cancel; the decline form's Send decline and Cancel.
function IntakeButtons({ p, q, d, st, stale }: { p: CardEnv; q: Ask; d: NonNullable<Ask["draft"]>; st: IntakeState; stale: boolean }) {
  const { repo, busy, setIntakeOf } = p;
  const t = useT();
  const key = p.cardKey;
  const who = actorText(q.ref, q.role);
  const body = d.body ?? "";
  const open = (form: "edit" | "decline") => setIntakeOf(key, form === "edit"
    ? { form, title: d.title ?? "", labels: (d.labels ?? []).join(", "), body, seed: draftSeed(d) }
    : { form });
  if (st.form === "edit") {
    const sendEdited = () => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "once", shown: d, draft: { title: st.title, labels: labelList(st.labels), body: st.body } }), t("needsYou.intake.filedEdited")).then((ok) => { if (ok) setIntakeOf(key, null); });
    return (
      <>
        <Btn kind="accent" label={t("needsYou.intake.fileEdited")} a11y={t("needsYou.intake.fileEditedA11y", { who })} disabled={p.locked || !!busy || !st.title.trim() || stale} onPress={sendEdited} />
        <Btn kind="quiet" label={t("common.cancel")} a11y={t("needsYou.intake.cancelEdit")} onPress={() => setIntakeOf(key, null)} />
      </>
    );
  }
  if (st.form === "decline") {
    return (
      <>
        <Btn kind="danger" label={t("needsYou.intake.sendDecline")} a11y={t("needsYou.intake.declineA11y", { who })} disabled={p.locked || !!busy}
          onPress={() => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "deny", ...(st.note.trim() ? { note: st.note.trim() } : {}) }), t("needsYou.intake.declined")).then((ok) => { if (ok) setIntakeOf(key, null); })} />
        <Btn kind="quiet" label={t("common.cancel")} a11y={t("needsYou.intake.cancelDecline")} onPress={() => setIntakeOf(key, null)} />
      </>
    );
  }
  const can = intakeButtonState(d, !!busy);
  return (
    <>
      <Btn kind="accent" label={t("needsYou.intake.file")} a11y={t("needsYou.intake.fileA11y", { who })} disabled={p.locked || !can.file} onPress={() => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "once", shown: d }), t("needsYou.intake.filed"))} />
      <Btn kind="secondary" label={t("needsYou.intake.edit")} a11y={t("needsYou.intake.editA11y", { who })} disabled={p.locked || !can.edit} onPress={() => open("edit")} />
      <Btn kind="danger" label={t("needsYou.intake.decline")} a11y={t("needsYou.intake.declineA11y", { who })} disabled={p.locked || !can.decline} onPress={() => open("decline")} />
    </>
  );
}

// A worker asks to file an issue: the draft, its edit or decline form, and the buttons for each.
function IntakeCard({ p, q, d }: { p: CardEnv; q: Ask; d: NonNullable<Ask["draft"]> }) {
  const { c, compact } = useUi();
  const t = useT();
  const { setIntakeOf } = p;
  const sup = useSupervisorRow(p.status);
  const key = p.cardKey;
  const who = actorText(q.ref, q.role);
  const st = p.intake[key] ?? NO_INTAKE;
  const body = d.body ?? "";
  const long = body.length > BODY_PREVIEW;
  const toggle = bodyToggle(st.full, t);
  const field = (name: MessageKey, value: string | null | undefined) => (
    <View key={name} style={{ flexDirection: "row", gap: space[2] }}>
      <Text style={{ width: 64, fontSize: type.meta.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{t(name)}</Text>
      <Text selectable style={{ flex: 1, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{value || "-"}</Text>
    </View>
  );
  const input = (labelKey: MessageKey, value: string, onChange: (v: string) => void, multiline = false) => (
    <TextInput key={`${key}:${labelKey}`} multiline={multiline} defaultValue={value} onChangeText={onChange} accessibilityLabel={t(labelKey)} textAlignVertical="top"
      style={{ paddingHorizontal: space[2] + optical, paddingVertical: space[2], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize, ...(multiline ? { minHeight: 120 } : {}) }} />
  );
  const stale = st.form === "edit" && st.seed !== draftSeed(d);
  return (
    <Row first={p.first} icon="ShieldQuestion" iconColor={c.statusDanger} tag={p.tag} {...sup}
      title={p.strong(t("needsYou.intake.asks", { who }))}
      meta={p.tagged(waitingMeta(q, p.now, t).filter(Boolean).join(" · "))}>
      <SupervisorNote p={p} />
      <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
        {showLegacySupervisorNote(q.supervisor?.note, p.status) ? <Meta text={t("supervisor.legacyNote", { note: q.supervisor!.note ?? "" })} /> : null}
        {d.error ? (
          <View style={{ gap: space[1] }}>
            <InlineError text={t("needsYou.intake.unreadable", { error: d.error })} />
            {q.subject ? <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground, backgroundColor: c.surface2, borderRadius: radius.control - optical, paddingHorizontal: space[1] }}>{q.subject}</Text> : null}
          </View>
        ) : (
          <View style={{ gap: space[1] }}>
            {field("needsYou.intake.field.repository", d.repo)}
            {field("needsYou.intake.field.title", d.title)}
            {field("needsYou.intake.field.type", d.type)}
            {field("needsYou.intake.field.labels", (d.labels ?? []).join(", "))}
            {field("needsYou.intake.field.body", st.full || !long ? body : `${body.slice(0, BODY_PREVIEW)}…`)}
            {long ? <View style={{ flexDirection: "row" }}><Btn kind="quiet" label={toggle.label} a11y={toggle.a11y} expanded={st.full} onPress={() => setIntakeOf(key, { full: !st.full })} /></View> : null}
          </View>
        )}
        {stale ? <InlineError text={t("needsYou.intake.stale")} /> : null}
        {st.form === "edit" ? (
          <View style={{ gap: space[2] }}>
            {input("needsYou.intake.field.title",st.title, (v) => setIntakeOf(key, { title: v }))}
            {input("needsYou.intake.labelsInput",st.labels, (v) => setIntakeOf(key, { labels: v }))}
            {input("needsYou.intake.field.body",st.body, (v) => setIntakeOf(key, { body: v }), true)}
          </View>
        ) : null}
        {st.form === "decline" ? input("needsYou.intake.declineNote",st.note, (v) => setIntakeOf(key, { note: v }), true) : null}
        {!d.error && d.noEdit && st.form !== "decline" ? <Meta text={t("needsYou.intake.editOff", { reason: d.noEdit })} /> : null}
      </View>
      {p.failure(p.repo, key)}
      {p.actions(<IntakeButtons p={p} q={q} d={d} st={st} stale={stale} />)}
    </Row>
  );
}

// The Always allow label: a page fetch leaves the pattern `fetch <domain>` and the button names the domain.
function alwaysLabel(t: Translate, pattern: string | null | undefined): string {
  const domain = /^fetch (\S+)$/.exec(pattern ?? "")?.[1];
  return domain ? t("needsYou.permission.alwaysAllowDomain", { domain }) : t("needsYou.permission.alwaysAllow");
}

// A worker asks to run a command: Deny, Allow once and, for a command with a pattern, Always allow behind its own confirmation.
function PermissionCard({ p, q }: { p: CardEnv; q: Ask }) {
  const { c } = useUi();
  const t = useT();
  const { repo, busy, confirm } = p;
  const sup = useSupervisorRow(p.status);
  const key = p.cardKey;
  const who = actorText(q.ref, q.role);
  const always = confirm.armed === key;
  return (
    <Row first={p.first} icon="ShieldQuestion" iconColor={c.statusDanger} tag={p.tag} {...sup}
      title={<>{p.strong(t("needsYou.permission.asks", { who }))}{q.subject ? <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground, backgroundColor: c.surface2, borderRadius: radius.control - optical, paddingHorizontal: space[1] }}>{q.subject}</Text> : null}</>}
      meta={p.tagged([q.provider, q.model, q.at ? t("needsYou.waiting", { age: age(q.at, p.now, t) }) : null, q.rule ? t("needsYou.permission.rule", { rule: q.rule }) : null].filter(Boolean).join(" · "))}>
      <SupervisorNote p={p} />
      {showLegacySupervisorNote(q.supervisor?.note, p.status) ? <View style={{ paddingLeft: space[7] - space[1] }}><Meta text={t("supervisor.legacyNote", { note: q.supervisor!.note ?? "" })} /></View> : null}
      {p.failure(repo, key)}
      {p.actions(<>
        <Btn kind="danger" label={t("needsYou.permission.deny")} a11y={t("needsYou.permission.denyA11y", { subject: q.subject ?? "" })} disabled={p.locked || !!busy} onPress={() => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "deny" }), t("needsYou.permission.denied"))} />
        <Btn kind="secondary" label={t("needsYou.permission.allowOnce")} a11y={t("needsYou.permission.allowOnceA11y", { subject: q.subject ?? "" })} disabled={p.locked || !!busy} onPress={() => void p.send(repo, key,() => p.respond({ repo, run: q.run, request: q.request, answer: "once" }), t("needsYou.permission.allowedOnce"))} />
        {/* A script-like command has no pattern worth remembering: only Deny and Allow once. */}
        {q.pattern === null ? null : (
          <Btn kind={always ? "accent" : "secondary"} label={always ? t("needsYou.permission.allowInAll", { what: q.pattern ?? q.subject }) : alwaysLabel(t, q.pattern)} a11y={always ? t("needsYou.permission.alwaysConfirmA11y", { pattern: q.pattern ?? "", role: q.role }) : t("needsYou.permission.alwaysA11y", { pattern: q.pattern ?? "" })} disabled={p.locked || !!busy}
            onPress={() => {
              if (confirm.press(key) !== "confirm") return;
              void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "always" }), t("needsYou.permission.allowedInAll", { role: q.role }));
            }} />
        )}
        {always ? <Btn kind="quiet" label={t("common.cancel")} a11y={t("common.cancel")} onPress={() => confirm.clear()} /> : null}
        <EditEntryButton p={p} q={q} hidden={always} />
      </>)}
      <EntryEditor p={p} q={q} />
    </Row>
  );
}

// Edit next to Always allow: it opens or closes the entry editor. A command with no pattern has none.
function EditEntryButton({ p, q, hidden }: { p: CardEnv; q: Ask; hidden: boolean }) {
  const t = useT();
  const key = p.cardKey;
  if (q.pattern === null || hidden) return null;
  return (
    <Btn kind="quiet" label={t("needsYou.permission.editEntry")} a11y={t("needsYou.permission.editEntryA11y", { pattern: q.pattern })} expanded={!!p.entryForms[key]} disabled={p.locked || !!p.busy}
      onPress={() => p.setEntryForms((all) => { const { [key]: open, ...rest } = all; return open ? rest : { ...rest, [key]: entryFormOf(q) }; })} />
  );
}

const DECISION_LABEL: Record<PermissionDecision, MessageKey> = { allow: "settings.perm.d.allow", ask: "settings.perm.d.ask", deny: "settings.perm.d.deny" };
const MATCH_DELAY_MS = 400;

// The match count of the edited pattern over the last 7 days, with whether it covers the pending request. It waits for a pause in
// typing. An answer counts only for the key it was asked for, and a change of the key drops the answer still in flight.
function useEntryMatch(repo: string, q: Ask, form: EntryForm): EntryMatch | null {
  const read = useRpc(permissionMatch);
  const [answer, setAnswer] = useState<EntryMatch | null>(null);
  const [guard] = useState(createRequestGuard);
  const { role, pattern, decision } = form;
  const key = entryMatchKey(form);
  useEffect(() => {
    if (!pattern.trim()) return undefined;
    const timer = setTimeout(() => {
      const token = guard.begin();
      read({ repo, role, pattern: pattern.trim(), decision, run: q.run, request: q.request }).then(
        (r) => { if (guard.isCurrent(token)) setAnswer({ key, count: r.count, coversRequest: r.coversRequest }); },
        (e) => { if (guard.isCurrent(token)) setAnswer({ key, error: e instanceof Error ? e.message : String(e) }); },
      );
    }, MATCH_DELAY_MS);
    return () => { clearTimeout(timer); guard.cancel(); };
  }, [key, guard, read, repo, role, pattern, decision, q.run, q.request]);
  return answer?.key === key ? answer : null;
}

// The inline editor of "Always allow": the pattern, the decision, the role and where it is saved, with the 7-day match count.
// Save stays off until the engine-side check says the pattern covers this request; a refusal of the engine shows on the card.
function EntryEditor({ p, q }: { p: CardEnv; q: Ask }) {
  const form = p.entryForms[p.cardKey];
  return form ? <EntryEditorBody p={p} q={q} form={form} /> : null;
}

function EntryEditorBody({ p, q, form }: { p: CardEnv; q: Ask; form: EntryForm }) {
  const { c } = useUi();
  const t = useT();
  const { repo, busy } = p;
  const key = p.cardKey;
  const match = useEntryMatch(repo, q, form);
  const set = (patch: Partial<EntryForm>) => p.setEntryForms((all) => ({ ...all, [key]: patchEntryForm(form, patch) }));
  const close = () => p.setEntryForms((all) => { const { [key]: _open, ...rest } = all; return rest; });
  const group = (name: string, children: ReactNode) => <View accessibilityRole="radiogroup" accessibilityLabel={name} style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1], alignSelf: "flex-start", backgroundColor: c.surface2, borderRadius: radius.card, padding: optical }}>{children}</View>;
  const style = { fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted } as const;
  const ready = entrySaveReady(form, match);
  const save = () => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "always", ...entryRespondFields(form) })).then((ok) => { if (ok) close(); });
  let status: ReactNode = null;
  if (form.pattern.trim()) {
    if (!match) status = <Text accessibilityLiveRegion="polite" style={style}>{t("needsYou.permission.entryCounting")}</Text>;
    else if ("error" in match) status = <InlineError text={t("needsYou.permission.entryCountFailed", { error: match.error })} />;
    else status = (
      <View accessibilityLiveRegion="polite" style={{ gap: space[1] }}>
        <Text style={{ ...style, color: c.foreground }}>{t("needsYou.permission.entryCount", { count: match.count })}</Text>
        {match.coversRequest === true ? null : <InlineError text={t("needsYou.permission.entryNoCover")} />}
      </View>
    );
  }
  return (
    <View style={{ gap: space[2], paddingLeft: space[7] - space[1] }}>
      <SettingInput value={form.pattern} onChangeText={(v) => set({ pattern: v })} label={t("settings.perm.pattern")} mono autoFocus />
      {group(t("settings.perm.decision"), PERMISSION_DECISIONS.map((d) => <ChoiceChip key={d} on={form.decision === d} label={t(DECISION_LABEL[d])} onPress={() => set({ decision: d })} />))}
      {group(t("settings.perm.roles"), entryRoles(q.role).map((r) => <ChoiceChip key={r} on={form.role === r} label={r === "*" ? t("settings.perm.allRoles") : r} onPress={() => set({ role: r })} />))}
      {group(t("settings.perm.scope"), (["local", "repo"] as const).map((s) => <ChoiceChip key={s} on={form.scope === s} label={t(s === "local" ? "settings.perm.scopeLocal" : "settings.perm.scopeRepo")} disabled={s === "repo" && form.role === "*"} onPress={() => set({ scope: s })} />))}
      {status}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
        <Btn kind="accent" label={t("needsYou.permission.entrySave")} a11y={t("needsYou.permission.entrySave")} disabled={p.locked || !!busy || !ready} onPress={save} />
        <Btn kind="quiet" label={t("common.cancel")} a11y={t("common.cancel")} onPress={close} />
      </View>
    </View>
  );
}

// The title of a decision card: a hand-back and an ask name their issue or PR and the worker, any other kind its own title.
function decisionTitle(d: Decision, refLabel: string, role: string | null, title: string | null, t: Translate): string {
  const worker = role ?? t("needsYou.decision.worker");
  if (d.kind === "ask" && role === "handback") return [refLabel, t("needsYou.decision.handBack")].filter(Boolean).join(" · ");
  if (d.kind === "ask") return refLabel ? `${refLabel} · ${t("needsYou.decision.asks", { who: worker })}` : t("needsYou.decision.asks", { who: actorText(undefined, worker) });
  return [t(KIND_TITLES[d.kind] ?? "needsYou.kind.decision"), refText(d.ref), title].filter(Boolean).join(" · ");
}

// A decision of the engine or an ask of a worker: the choices, one row of quiet engine options with the agent buttons at
// its right end, the note field, and Details at the bottom.
function DecisionCard({ p, d }: { p: CardEnv; d: Decision }) {
  const { c, compact } = useUi();
  const t = useT();
  const toast = useToast();
  const { repo, busy, a, decide, discuss, openDetails, setOpenDetails, confirmDrop, confirmClose, discussErrors, setDiscussErrors, clearDiscussError, noteFor, setNoteFor, note, setNote, patterns, setPatterns } = p;
  const key = p.cardKey;
  const f = d.facts;
  const factLines = d.kind !== "rule-gap" && d.kind !== "host-fault" ? decisionFactLines(f, getLanguage(), t) : [];
  const rec = d.recommendation;
  // Comparable choices stay open with their effect, pros and cons beside their own control. Fixed engine options
  // (Reply, Park, Give up, Use my session, Close issue as not planned) sit in one wrapping row of quiet buttons, each
  // with its effect in its accessible label and as a hover tooltip. Give up and Close keep their own confirmation, and
  // Close is never the primary choice.
  const { choices, workflow, closeOption, primary } = groupDecisionOptions(d.options, rec?.option ?? null);
  // Reply sits in the letter row of a card with bubbles, so the quiet row leaves it out there.
  const engineOptions = [...workflow.filter((o) => !(usesChoiceBubbles(d, choices) && o.id === "reply")), ...(closeOption ? [closeOption] : [])];
  // The recommendation marks one rendered option and shows its reason one time under it, never on the close option.
  const marked = rec && rec.option !== closeOption?.id && [...choices, ...workflow].some((o) => o.id === rec.option) ? rec : null;
  const recommendedWorkflow = marked ? workflow.find((o) => o.id === marked.option) ?? null : null;
  // The status note of an escalated card copies the reason of the recommendation. When a visible mark shows that reason,
  // the status shows it no more, not in its line and not in the accessible name of its tag.
  const noteShownByMark = hideNoteForMark(p.status?.note, marked);
  const sup = useSupervisorRow(p.status && noteShownByMark ? { ...p.status, note: null } : p.status);
  // A worker ask with choices shows lettered bubbles and one row of letter buttons. Its Reply moves into that row as Reply other.
  const bubbles = usesChoiceBubbles(d, choices);
  const letters = choiceLetters(choices);
  const replyOption = bubbles ? workflow.find((o) => o.id === "reply") ?? null : null;
  const detailsOpen = Boolean(openDetails[key]);
  // One note field serves the card. With an option in `noteFor`, the option needs a note first (Reply other, Use my session)
  // and Send stays off until the note has text. With no option (`noteFor.option` empty), the field holds an optional note
  // for the next letter that the maintainer taps.
  const noteOpen = noteFor?.key === key;
  const noting = noteOpen ? d.options.find((o) => o.id === noteFor.option) : undefined;
  const noteOnly = bubbles && noteOpen && !noting;
  type DecisionOption = (typeof d.options)[number];
  const renderedLabel = (o: DecisionOption) => t.message(o.labelMsg, o.label);
  const renderedEffect = (o: DecisionOption) => t.message(o.effectMsg, o.effect);
  // A rule-gap card edits the proposed pattern before Allow; the pattern goes only with Allow (ruleGapDecideInput).
  const ruleGap = d.kind === "rule-gap";
  const proposed = d.context?.pattern ?? "";
  const patternDraft = ruleGapDraft(d, patterns[key]);
  const disarm = () => { confirmDrop.clear(); confirmClose.clear(); };
  const answer = (o: DecisionOption) => {
    // An answer made elsewhere drops an armed Give up or Close, so a refused answer never brings the card back armed.
    disarm();
    if (ruleGap) {
      const input = ruleGapDecideInput(d, o.id, patternDraft);
      if (!input) return;
      void p.send(repo, key, () => decide({ repo, id: d.id, ...input }), `${d.id}: ${renderedLabel(o)}`);
      return;
    }
    if (o.needsNote) {
      // A note typed in the shared field becomes the start of the reply, so the text is never dropped.
      if (!noteOnly) setNote("");
      return setNoteFor({ key, option: o.id });
    }
    // A note typed in the shared field goes with a tap on any letter. It stays when the answer is refused.
    void p.send(repo, key, () => decide({ repo, id: d.id, ...choiceDecideInput(o.id, note, noteOnly) }), `${d.id}: ${renderedLabel(o)}`).then((ok) => {
      if (clearsNote(ok, noteOnly)) { setNoteFor(null); setNote(""); }
    });
  };
  // One choice and its control: the identifier plus label (an A to F or number id reads as `C. label`),
  // the effect, and the pros and cons when the record has them. An old record shows its effect only.
  // A card with bubbles shows the display letter instead (choiceLetters); the answer still sends the original id.
  const optionLabel = (o: DecisionOption) => (bubbles && letters.has(o.id) ? `${letters.get(o.id)}. ${renderedLabel(o)}` : displayOptionLabel(o.id, renderedLabel(o)));
  // A maintainer-only option on a card that is not maintainer-only says so in its accessible label, not in its visible one.
  const withOwner = (o: DecisionOption, a11y: string) => (o.maintainerOnly && !d.maintainerOnly ? `${a11y}. ${t("needsYou.decision.onlyYouA11y")}` : a11y);
  // `shown` is the visible text of the button when it differs from the option label (Reply other), so the name contains it.
  // An option that allows a command names it in full in its accessible label too, so a screen reader hears what the answer allows.
  const answerA11y = (o: DecisionOption, recommended = false, shown = optionLabel(o)) => withOwner(o, t(recommended ? "needsYou.decision.answerRecA11y" : "needsYou.decision.answerA11y", { id: d.id, label: shown, effect: [renderedEffect(o), allowsText(o.allows, t)].filter(Boolean).join(". ") }));
  // On compact widths the control sits below the option body instead of squeezing beside it.
  const optionRow = compact ? "column" as const : "row" as const;
  // On compact widths the option shows its label as a heading of its own, so the body leaves out the bold label line.
  const optionBody = (o: DecisionOption) => (
    <View style={{ flex: 1, gap: optical }}>
      {compact ? null : <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: c.foreground }}>{optionLabel(o)}</Text>}
      <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{renderedEffect(o)}</Text>
      {o.allows ? <Meta text={allowsText(o.allows, t) ?? ""} /> : null}
      {o.pros?.length ? o.pros.map((pro) => <Meta key={pro} text={t("needsYou.decision.pro", { text: pro })} />) : null}
      {o.cons?.length ? o.cons.map((con) => <Meta key={con} text={t("needsYou.decision.con", { text: con })} />) : null}
    </View>
  );
  // One option from its parts (decisionOptionParts): on compact widths a divider, the heading, the option's own mark, the body and the control.
  const renderOptions = (list: DecisionOption[], control: (o: DecisionOption) => ReactNode) =>
    decisionOptionParts(list, marked?.option ?? null, compact).map(({ id, parts }) => {
      const o = list.find((x) => x.id === id)!;
      const node = (part: OptionPart) => {
        switch (part) {
          case "divider": return <View key={part} style={{ height: 1, backgroundColor: c.border }} />;
          case "heading": return <Text key={part} style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: c.foreground }}>{optionLabel(o)}</Text>;
          case "mark": return marked ? <RecommendedMark key={part} rec={marked} marked /> : null;
          default: return null;
        }
      };
      const bodyAndControl = (
        <View key="row" style={{ flexDirection: optionRow, gap: space[2], alignItems: "flex-start" }}>
          {optionBody(o)}
          {control(o)}
        </View>
      );
      return (
        <View key={id} style={{ gap: compact ? space[2] : optical }}>
          {parts.map((part) => (part === "body" ? bodyAndControl : node(part)))}
        </View>
      );
    });
  const role = d.context?.role ?? null;
  const title = decisionTitleText(d, t.message);
  const refLabel = [d.ref?.pr || d.ref?.issue ? refText(d.ref, role ?? undefined) : null, title].filter(Boolean).join(" ");
  const handback = d.kind === "ask" && role === "handback";
  // The refusal shows on a line of its own (d.refused), so the question leaves out the line the panel adds to it.
  const question = decisionQuestion(d, t.message);
  // On the hand-back card, the note of "Use my session" is a Paseo agent ID.
  const agentId = handback && noting?.id === "mine";
  const notingLabel = noting ? renderedLabel(noting) : "";
  const noteLabelText = () => {
    if (!noting) return t("needsYou.decision.noteForCard", { id: d.id });
    return agentId ? t("needsYou.decision.agentId") : t("needsYou.decision.noteFor", { id: d.id, label: notingLabel });
  };
  const noteLabel = noteLabelText();
  const notePlaceholder = () => {
    if (!noting) return t("needsYou.decision.notePlaceholder");
    if (agentId) return t("needsYou.decision.agentId");
    return t(noting.needsNote ? "needsYou.decision.yourAnswer" : "needsYou.decision.optionalNote", { label: notingLabel });
  };
  const who = decisionTitle(d, refLabel, role, title, t);
  // The run shows one time in the details: the run of the decision, else the run that failed.
  const runId = d.run ?? f?.failure?.run ?? null;
  const reasonLine = f?.failure ? [f.failure.summary, f.failure.error].filter(Boolean).join(" · ") : "";
  // The two agent buttons sit at the right end of the option row on every width.
  const discussBtn = p.openAgent ? (
    <Btn
      kind="quiet"
      icon="MessagesSquare"
      label={t("needsYou.decision.startDiscussion")}
      a11y={t("needsYou.decision.startDiscussionFor", { id: d.id })}
      disabled={p.locked || !!busy}
      onPress={() => {
        if (p.locked) return;
        clearDiscussError(key);
        void a.act(`${key}:discuss`, async () => {
          const res = await discuss({ repo, id: d.id });
          clearDiscussError(key);
          p.openAgent!(res.agentId);
          return {};
        }, t("needsYou.decision.discussionOpened"), (m) => setDiscussErrors((prev) => ({ ...prev, [key]: m })));
      }}
    />
  ) : null;
  const chatBtn = d.agentId && p.openAgent ? <Btn kind="quiet" icon="SquareArrowOutUpRight" label={t("needsYou.openChat")} a11y={t("needsYou.openChatFor", { name: d.id })} onPress={() => p.openAgent!(d.agentId!)} /> : null;
  // One engine option as a quiet button: its effect is the accessible description and the web tooltip. Give up and Close
  // use the danger text color and ask to confirm first; a tap arms the confirm block that takes the row's place.
  const confirmerOf = (o: DecisionOption) => {
    if (o.id === "drop") return confirmDrop;
    return o.id === closeOption?.id ? confirmClose : null;
  };
  const engineButton = (o: DecisionOption) => {
    const confirms = confirmerOf(o);
    return (
      <Btn key={o.id} kind="quiet" tone={confirms ? "danger" : undefined} label={optionLabel(o)} a11y={answerA11y(o, recommendedWorkflow?.id === o.id)} title={renderedEffect(o)} disabled={p.locked || !!busy}
        onPress={() => (confirms ? confirms.press(confirmKey(repo, d.id)) : answer(o))} />
    );
  };
  // The armed option, when a tap on Give up or Close asked to confirm: the confirm block replaces the option row.
  const armedOption = engineOptions.find((o) => (o.id === "drop" ? isArmed(confirmDrop.armed, repo, d.id) : o.id === closeOption?.id && isArmed(confirmClose.armed, repo, d.id))) ?? null;
  const cancelConfirmA11y = (o: DecisionOption) => t("needsYou.decision.cancelConfirmA11y", { id: d.id, label: optionLabel(o) });
  // The confirm block is a live region, so the effect sentence is announced when it appears.
  const confirmBlock = (o: DecisionOption) => (
    <View accessibilityLiveRegion="polite" style={{ gap: space[2] }}>
      <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{renderedEffect(o)}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
        <Btn kind="danger" label={t("needsYou.decision.confirm")} a11y={t("needsYou.decision.confirmA11y", { id: d.id, label: optionLabel(o) })} disabled={p.locked || !!busy}
          onPress={() => { disarm(); void p.send(repo, key, () => decide({ repo, id: d.id, option: o.id }), `${d.id}: ${renderedLabel(o)}`); }} />
        <Btn kind="quiet" label={t("common.cancel")} a11y={cancelConfirmA11y(o)} onPress={disarm} />
      </View>
    </View>
  );
  // The block replaces the pressed button, which unmounts and drops focus. Arming moves focus to Cancel, and disarming
  // returns it to the option button, but only when focus was lost (refocusIfLost leaves focus that sits on a control).
  const armedBefore = useRef<DecisionOption | null>(null);
  useEffect(() => {
    const before = armedBefore.current;
    armedBefore.current = armedOption;
    if (Platform.OS !== "web" || !!armedOption === !!before) return;
    const label = armedOption ? cancelConfirmA11y(armedOption) : answerA11y(before!, recommendedWorkflow?.id === before!.id);
    refocusIfLost(label, (globalThis as { document?: FocusDoc }).document, cssEscaper(globalThis))?.focus();
  }, [armedOption?.id]); // eslint-disable-line react-hooks/exhaustive-deps -- the labels are read once, when the armed option changes
  const hasRow = Boolean(engineOptions.length || discussBtn || chatBtn);
  return (
    <Row first={p.first} icon={d.maintainerOnly ? "ShieldAlert" : "CircleHelp"} iconColor={d.maintainerOnly ? c.statusWarning : c.foreground} tag={p.tag} {...sup}
      title={p.strong(who)}
      meta={p.tagged([d.maintainerOnly ? t("needsYou.decision.maintainerOnly") : null, ago(d.at, p.now, t)].filter(Boolean).join(" · "))}>
      {/* An escalated status carries the recommendation's reason as its note. Hide it only when a visible choice shows the same reason. */}
      {noteShownByMark ? null : <SupervisorNote p={p} />}
      <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
        <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{question}</Text>
        {d.refused ? <InlineError text={t("needsYou.decision.refused", { reason: d.refused })} /> : null}
        {f?.failure?.denials?.length ? <Meta text={t("needsYou.decision.brokerDenied", { list: f.failure.denials.map((x) => `${x.shape} (${x.rule})`).join(", ") })} /> : null}
        {ruleGap ? (
          <View style={{ gap: optical }}>
            <Meta text={t("needsYou.decision.pattern")} />
            <TextInput key={`${key}:pattern:${proposed}`} defaultValue={patternDraft} onChangeText={(text) => setPatterns((prev) => ({ ...prev, [key]: { base: proposed, text } }))}
              accessibilityLabel={t("needsYou.decision.patternFor", { id: d.id })} placeholder={t("needsYou.decision.pattern")} autoCapitalize="none" autoCorrect={false}
              style={{ padding: space[2] + optical, borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontFamily: MONO, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize }} />
            {typeof d.context?.count === "number" ? <Meta text={t("needsYou.decision.patternCount", { count: d.context.count })} /> : null}
          </View>
        ) : null}
        {bubbles ? (
          <>
            <ChoiceBubbles choices={choices} marked={marked} labelOf={optionLabel} effectOf={renderedEffect} />
            {marked && replyOption && recommendedWorkflow === replyOption ? <RecommendedMark rec={marked} marked option={optionLabel(replyOption)} /> : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
              {choices.map((o) => (
                <Btn key={o.id} kind={primary?.id === o.id ? "accent" : "quiet"} label={letters.get(o.id) ?? o.id} a11y={answerA11y(o, marked?.option === o.id)} title={renderedEffect(o)} disabled={p.locked || !!busy}
                  onPress={() => answer(o)} />
              ))}
              {replyOption ? (
                <Btn kind="quiet" label={t("needsYou.decision.replyOther")} a11y={answerA11y(replyOption, recommendedWorkflow === replyOption, t("needsYou.decision.replyOther"))} title={renderedEffect(replyOption)} disabled={p.locked || !!busy}
                  onPress={() => answer(replyOption)} />
              ) : null}
              <Btn kind="quiet" icon="MessageSquare" label={t("needsYou.decision.addNote")} a11y={t("needsYou.decision.addNoteA11y", { id: d.id })} expanded={noteOnly} disabled={p.locked || !!busy || !!noting}
                onPress={() => { if (noteOnly) { setNoteFor(null); setNote(""); return; } setNote(""); setNoteFor({ key, option: "" }); }} />
            </View>
          </>
        ) : renderOptions(choices, (o) => {
          // Only the primary choice is filled. On compact widths it is full width under its effect.
          const isPrimary = primary?.id === o.id;
          const full = compact && isPrimary;
          return (
            <View style={{ flexDirection: full ? "column" : "row", flexWrap: full ? "nowrap" : "wrap", alignItems: full ? "stretch" : "center", gap: optical, maxWidth: "100%", alignSelf: compact ? "stretch" : undefined }}>
              <Btn kind={isPrimary ? "accent" : "quiet"} full={full} label={optionLabel(o)} a11y={answerA11y(o)} disabled={p.locked || !!busy || (ruleGap && !ruleGapDecideInput(d, o.id, patternDraft))}
                onPress={() => answer(o)} />
            </View>
          );
        })}
      </View>
      {p.failure(repo, key)}
      {discussErrors[key] ? <InlineError text={t("needsYou.decision.discussFailed", { error: discussErrors[key] })} /> : null}
      {hasRow ? (
        <View style={{ gap: space[2], paddingLeft: space[7] - space[1] }}>
          {marked && recommendedWorkflow && recommendedWorkflow !== replyOption ? <RecommendedMark rec={marked} marked option={optionLabel(recommendedWorkflow)} /> : null}
          {armedOption ? confirmBlock(armedOption) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] }}>
            {armedOption ? null : engineOptions.map(engineButton)}
            {discussBtn || chatBtn ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[1], marginLeft: "auto" }}>{discussBtn}{chatBtn}</View> : null}
          </View>
        </View>
      ) : null}
      {noting || noteOnly ? (
        <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
          <TextInput key={`${key}:${noting?.id ?? "note"}`} multiline autoFocus defaultValue={note} onChangeText={setNote} accessibilityLabel={noteLabel} placeholder={notePlaceholder()} textAlignVertical="top"
            style={{ minHeight: 64, padding: space[2] + optical, borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize }} />
          {p.actions(<>
            {noting ? (
              <Btn kind="accent" label={t("needsYou.decision.send")} a11y={t("needsYou.decision.sendFor", { label: notingLabel, id: d.id })} disabled={p.locked || !!busy || (!!noting.needsNote && !note.trim())}
                onPress={() => void p.send(repo, key, () => decide({ repo, id: d.id, option: noting.id, ...(note.trim() ? { note: note.trim() } : {}) }), `${d.id}: ${notingLabel}`).then((ok) => { if (ok) { setNoteFor(null); setNote(""); } })} />
            ) : null}
            <Btn kind="quiet" label={t("common.cancel")} a11y={t("needsYou.decision.cancelNote", { id: d.id })} onPress={() => { setNoteFor(null); setNote(""); }} />
          </>)}
        </View>
      ) : null}
      {p.actions(<Btn kind="quiet" iconRight={detailsOpen ? "ChevronDown" : "ChevronRight"} expanded={detailsOpen} label={t("needsYou.decision.details")} a11y={t(detailsOpen ? "needsYou.decision.hideDetailsFor" : "needsYou.decision.showDetailsFor", { id: d.id })} onPress={() => setOpenDetails((prev) => ({ ...prev, [key]: !prev[key] }))} />)}
      {detailsOpen ? (
        <View style={{ paddingLeft: space[7] - space[1], gap: optical }}>
          <Meta text={t("needsYou.decision.id", { id: d.id })} />
          {runId ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: optical }}>
              <Meta text={t("needsYou.decision.run", { run: runId })} />
              <IconButton icon="Copy" label={t("needsYou.decision.copyRunA11y", { run: runId })} onPress={() => void copyText(runId).then(() => toast.show(t("common.copied")), () => toast.error(t("common.copyFailed")))} />
            </View>
          ) : null}
          {reasonLine ? <Meta text={t("needsYou.decision.reason", { reason: reasonLine })} /> : null}
          {f?.failure?.report ? <Meta text={f.failure.report} /> : null}
          {factLines.map((line) => <Meta key={line} text={line} />)}
        </View>
      ) : null}
    </Row>
  );
}

// A PR that waits on a merge hold: its title and a button that opens its review.
function MergeHoldCard({ p, e }: { p: CardEnv; e: Hold }) {
  const { c } = useUi();
  const t = useT();
  const open = <Btn kind="quiet" label={t("needsYou.openReview")} a11y={t("needsYou.openReviewOf", { n: e.pr })} disabled={!p.canOpenReview(p.repo, e.pr)} onPress={() => p.onOpenReview(p.repo, e.pr)} />;
  const sup = useSupervisorRow(p.status);
  return <Row first={p.first} icon="GitMerge" iconColor={c.statusWarning} tag={p.tag} {...sup} title={p.strong(holdTitle(e, t))} meta={p.tagged(holdMeta(e, t))} right={open}><SupervisorNote p={p} /></Row>;
}

// A PR that waits on the maintainer's review: `#n title`, the server's reason and issue, and Review. The reason already covers a hold.
function PrCard({ p, it }: { p: CardEnv; it: PrItem }) {
  const { c } = useUi();
  const t = useT();
  const review = <Btn kind="secondary" label={t("needsYou.review")} a11y={t("needsYou.reviewPr", { n: it.pr })} disabled={!p.canOpenReview(p.repo, it.pr)} onPress={() => p.onOpenReview(p.repo, it.pr)} />;
  const sup = useSupervisorRow(p.status);
  return <Row first={p.first} icon="GitPullRequest" iconColor={c.statusSuccess} tag={p.tag} {...sup} title={p.strong(`#${it.pr}${it.title ? ` ${it.title}` : ""}`)} meta={p.tagged(prCardMeta({ ...it, reason: t.message(it.reasonMsg, it.reason) }))} right={review}><SupervisorNote p={p} /></Row>;
}

// A follow-up report that needs the maintainer: the follow-up's title, its status and age, the action, and Report. Report takes
// the card out of Needs you (`follow-up seen`) and opens the report in the follow-up list.
function FollowUpCard({ p, it }: { p: CardEnv; it: FollowUpItem }) {
  const { c } = useUi();
  const t = useT();
  const done = it.report.status === "done";
  const sup = useSupervisorRow(p.status);
  const open = <Btn kind="secondary" label={t("needsYou.followUp.report")} a11y={t("needsYou.followUp.reportA11y", { title: it.followUp.title })} onPress={() => p.openFollowUp(p.repo, it.followUp.id, it.key, it.report.at)} />;
  return (
    <Row first={p.first} icon={done ? "CircleCheck" : "TriangleAlert"} iconColor={done ? c.statusSuccess : c.statusWarning} tag={p.tag} {...sup} title={p.strong(it.followUp.title)}
      meta={p.tagged([statusText(it.report.status, t), ago(it.report.at, p.now, t)].join(" · "))} right={open}>
      {it.report.action ? <View style={{ paddingLeft: space[7] - space[1] }}><Meta text={it.report.action} /></View> : null}
    </Row>
  );
}

// The one card of a Needs you item: a worker's question, a held issue filing or a command to run, a decision, a merge
// hold, a PR to review, or a follow-up report.
function NeedsCardView({ p, it }: { p: CardEnv; it: ForYouItem }) {
  if (it.kind === "followUp") return <FollowUpCard p={p} it={it} />;
  if (it.kind === "decision" && it.decision.kind === "follow-up-missing") return <FollowUpMissingCard p={p} decision={it.decision} />;
  if (it.kind === "decision") return <DecisionCard p={p} d={it.decision} />;
  if (it.kind === "mergeHold") return <MergeHoldCard p={p} e={it.entry} />;
  if (it.kind === "pr") return <PrCard p={p} it={it} />;
  const q = it.ask;
  // The server category picks the card, so the card and its tag always agree (shared/for-you.mjs).
  if (it.category === "question") return <QuestionCard p={p} q={q} />;
  if (q.held === "intake-file" && q.draft) return <IntakeCard p={p} q={q} d={q.draft} />;
  return <PermissionCard p={p} q={q} />;
}

// A card the supervisor handled in the last minutes: read-only, with no action, after the active cards.
function HandledCard({ h, first, tagged, now }: { h: SupervisorHandled; first: boolean; tagged(meta: string): string; now: number }) {
  const { c } = useUi();
  const t = useT();
  const sup = useSupervisorRow(h.supervisorStatus);
  const title = h.title ?? h.summary ?? h.key;
  return (
    <Row first={first} icon="CircleCheck" iconColor={c.statusSuccess} tag={t(CATEGORY_TAG[h.category])} {...sup}
      title={<Text numberOfLines={2} style={{ flexShrink: 1, fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foregroundMuted }}>{title}</Text>}
      meta={tagged([h.title && h.summary ? h.summary : null, h.supervisorStatus.note, ago(h.at, now, t)].filter(Boolean).join(" · "))} />
  );
}

// An item of the list: an active card, or a handled row after them.
type NeedsEntry = { card: NeedsCard } | { repo: string; h: SupervisorHandled };

// The short name of an item in the "N more" row of a compact list.
function itemName(it: ForYouItem, t: Translate): string {
  if (it.kind === "mergeHold") return t("needsYou.item.held", { n: it.pr });
  if (it.kind === "pr") return t("needsYou.item.pr", { n: it.pr });
  if (it.kind === "followUp") return t("needsYou.item.followUp");
  if (it.kind === "decision") return it.decision.id;
  return t("needsYou.item.permission");
}

// The filter row: All, then one chip per category that has items, each with its count (client/needs-you.ts).
function FilterRow({ chips, active, onPick }: { chips: { key: NeedsFilter; labelKey: MessageKey; count: number }[]; active: NeedsFilter; onPick(key: NeedsFilter): void }) {
  const t = useT();
  return (
    <View accessibilityRole="tablist" accessibilityLabel={t("needsYou.filter.label")} style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
      {chips.map((chip) => (
        <Press key={chip.key} accessibilityRole="tab" accessibilityLabel={`${t(chip.labelKey)}, ${chip.count}`} accessibilityState={{ selected: active === chip.key }} aria-selected={active === chip.key}
          hover={false} hitSlop={6} onPress={() => onPick(chip.key)}>
          <Chip label={t(chip.labelKey)} count={chip.count} selected={active === chip.key} />
        </Press>
      ))}
    </View>
  );
}

// Every row has an icon, one sentence, its category tag and its action. With nothing to show, the group is one line.
export function NeedsYou(p: {
  sources: NeedsSource[];
  openAgent?: (agentId: string) => void;
  canOpenReview(repo: string, pr: number): boolean;
  onOpenReview(repo: string, pr: number): void;
  onOpenFollowUp(repo: string, id: string): void;
}) {
  const { c, compact } = useUi();
  const t = useT();
  const toast = useToast();
  const a = useAct(toast);
  const markSeen = useMarkSeen();
  const decide = useDecideRpc();
  const discuss = useDiscussRpc();
  const respond = useRespondRpc();
  const confirm = useConfirm(null);
  const [more, setMore] = useState(false);
  const [openDetails, setOpenDetails] = useState<Record<string, boolean>>({});
  const confirmDrop = useConfirm(null);
  const confirmClose = useConfirm(null);
  const [discussErrors, setDiscussErrors] = useState<Record<string, string>>({});
  const clearDiscussError = (k: string) => setDiscussErrors((prev) => {
    if (!(k in prev)) return prev;
    const next = { ...prev };
    delete next[k];
    return next;
  });
  // What the user typed for an answer, and what a refused answer said, outlive this component: the For you tab unmounts
  // on a tab switch while the answer is still on its way (client/kept.ts, client/answered.ts).
  const [noteFor, setNoteFor] = useKept<{ key: string; option: string } | null>("needs:noteFor", null);
  const [note, setNote] = useKept("needs:note", "");
  // The pattern a user edited on a rule-gap card, per card, with the proposal it was typed for.
  const [patterns, setPatterns] = useKept<Record<string, { base: string; text: string }>>("needs:patterns", {});
  useSyncExternalStore(answered.subscribe, answered.version);
  // A held issue filing's card: which form is open (edit or decline), the edit fields, the decline note and whether the
  // whole body shows. Kept per card like the other answers.
  const [entryForms, setEntryForms] = useKept<Record<string, EntryForm>>("needs:entryForms", {});
  const [intake, setIntake] = useKept<Record<string, IntakeState>>("needs:intake", {});
  const setIntakeOf = (key: string, patch: Partial<IntakeState> | null) => setIntake((prev) => {
    const next = { ...prev };
    if (patch === null) delete next[key];
    else next[key] = { ...(prev[key] ?? NO_INTAKE), ...patch };
    return next;
  });
  const [qSel, setQSel] = useKept<Record<string, Record<string, string[]>>>("needs:qSel", {});
  const [qText, setQText] = useKept<Record<string, Record<string, string>>>("needs:qText", {});
  const [qReset, setQReset] = useKept<Record<string, Record<string, number>>>("needs:qReset", {});
  const now = useNow(1000);
  // The selected category lives for the session only (client/kept.ts), never in the settings.
  const [selected, setSelected] = useKept<NeedsFilter>("needs:filter", "all");
  const multi = p.sources.length > 1;
  const all: NeedsCard[] = p.sources.flatMap((src) => (src.needsYou?.items ?? []).map((it) => ({ src, it })));
  const total = p.sources.reduce((n, s) => n + (s.needsYou?.total ?? 0), 0);
  const loaded = p.sources.every((s) => !!s.needsYou);
  const filter = needsFilter(sumCounts(p.sources.flatMap((s) => (s.needsYou ? [s.needsYou.counts] : []))), selected);
  // A selected category that has no item left goes back to All (only on a loaded model: no data yet says nothing).
  useEffect(() => {
    if (loaded && filter.active !== selected) setSelected(filter.active);
  }, [loaded, filter.active, selected, setSelected]);
  const items = filterNeeds(all, filter.active, (card) => card.it.category);
  // The supervisor's recently handled cards (autopilot): they follow the filter but never count in the chips or the total.
  const handled = filterNeeds(p.sources.flatMap((src) => (src.needsYou?.handled ?? []).map((h) => ({ repo: src.repo, h }))), filter.active, (e) => e.h.category);
  // A source that failed to read: its push names the source the server could not read, or its subscription failed
  // before the first push. Only a feed with no model yet gets Retry: a push that reports its own error is the server's answer.
  const errors = p.sources.map((s) => ({ repo: s.repo, error: s.error ?? (s.needsYou ? null : s.feedError ?? null), retry: s.needsYou ? undefined : s.retry })).filter((s) => s.error);
  const marks = p.sources.filter(actionsLocked).map((s) => (
    <View key={s.repo}>
      <OldDataMark gate={mergeGates(s.stale ? s.gate : null, s.inboxStale ? s.inboxGate : null)} what={t("needsYou.waitsIn", { repo: s.repo })} />
    </View>
  ));
  const anyHandled = p.sources.some((s) => s.needsYou?.handled?.length);
  if (!all.length && !errors.length && !loaded) return <View style={{ gap: space[2] }}><Title text={t("needsYou.title")} />{marks}<Skeleton h={88} r={radius.panel} /></View>;
  if (!all.length && !anyHandled && !errors.length) {
    if (marks.length) return <View>{marks}<Meta text={t("needsYou.empty")} /></View>;
    return (
      <View accessible accessibilityLabel={t("needsYou.empty")} style={{ flexDirection: "row", alignItems: "center", gap: space[2], minHeight: 28 }}>
        <Icon name="Check" size={16} color={c.statusSuccess} />
        <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{t("needsYou.empty")}</Text>
      </View>
    );
  }
  const entries: NeedsEntry[] = [...items.map((card) => ({ card })), ...handled];
  const shown = compact && !more ? entries.slice(0, 2) : entries;
  const busy = a.busy;
  // An answer takes its card out of Needs you at once (client/answered.ts); a refusal brings the card back with the server's message.
  const send = (repo: string, key: string, fn: () => Promise<{ message?: string }>, done?: string) => {
    const source = p.sources.find((s) => s.repo === repo);
    if (!source || actionsLocked(source)) return Promise.resolve(false);
    const id = answered.answer(repo, key.slice(repo.length + 1));
    const cardKey = key.slice(repo.length + 1);
    return a.act(key, fn, done, (m) => { answered.drop(id); answered.fail(repo, cardKey, m); });
  };
  const failure = (repo: string, key: string) => { const m = answered.failure(repo, key.slice(repo.length + 1)); return m ? <InlineError text={t("needsYou.notSent", { reason: m })} /> : null; };
  const strong = (text: string) => <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{text}</Text>;
  const actions = (children: ReactNode) => <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], paddingLeft: space[7] - space[1] }}>{children}</View>;
  // The one busy flag, the kept answers and their setters go to every card; the card brings its own repository and key.
  const shared = {
    decide, discuss, respond, now, busy, a, openAgent: p.openAgent, canOpenReview: p.canOpenReview, onOpenReview: p.onOpenReview,
    openFollowUp: (repo: string, id: string, cardKey: string, at: string) => {
      const locked = () => { const s = p.sources.find((x) => x.repo === repo); return !s || actionsLocked(s); };
      markSeen(repo, id, cardKey, at, locked);
      p.onOpenFollowUp(repo, id);
    },
    send, failure, strong, actions,
    qSel, setQSel, qText, setQText, qReset, setQReset, intake, setIntakeOf, confirm, entryForms, setEntryForms,
    openDetails, setOpenDetails, confirmDrop, confirmClose,
    discussErrors, setDiscussErrors, clearDiscussError, noteFor, setNoteFor, note, setNote, patterns, setPatterns,
  };
  const row = (e: NeedsEntry, i: number) => {
    const repo = "card" in e ? e.card.src.repo : e.repo;
    const tagged = (meta: string) => (multi ? [repo, meta].filter(Boolean).join(" · ") : meta);
    if (!("card" in e)) return <HandledCard key={`${repo}:handled:${e.h.key}`} h={e.h} first={i === 0} tagged={tagged} now={now} />;
    const it = e.card.it;
    const cardKey = `${repo}:${it.key}`;
    const env: CardEnv = { ...shared, locked: actionsLocked(e.card.src), repo, cardKey, tag: t(CATEGORY_TAG[it.category]), status: it.supervisorStatus, first: i === 0, tagged };
    return <NeedsCardView key={cardKey} p={env} it={it} />;
  };
  return (
    <View style={{ gap: space[2] }}>
      <Title text={t("needsYou.title")} count={total} />
      {marks}
      {filter.chips.length ? <FilterRow chips={filter.chips} active={filter.active} onPick={setSelected} /> : null}
      {errors.map((s) => {
        const text = t(multi ? "needsYou.readFailedIn" : "needsYou.readFailed", { repo: s.repo, error: s.error ?? "" });
        return s.retry ? <FeedRetry key={s.repo} text={text} what={t("needsYou.waitsIn", { repo: s.repo })} onRetry={s.retry} /> : <InlineError key={s.repo} text={text} />;
      })}
      {entries.length ? (
        <Group>
          {shown.map(row)}
          {shown.length < entries.length ? (
            <Row onPress={() => setMore(true)} label={t("needsYou.showEvery")}>
              <Meta text={t("needsYou.more", { n: entries.length - shown.length, names: entries.slice(shown.length).map((e) => ("card" in e ? itemName(e.card.it, t) : t("needsYou.handled", { name: e.h.title ?? e.h.summary ?? e.h.key }))).join(", ") })} />
            </Row>
          ) : null}
        </Group>
      ) : null}
    </View>
  );
}
