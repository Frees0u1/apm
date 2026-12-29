// Add follow-up and Edit schedule sheets (docs/design.md section 12). Each submits one `apm-flow follow-up` command
// through server/apm.ts and keeps no local store of its own.
import { useRpc } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Animated, Text, View } from "react-native";
import { followUpAdd, followUpSchedule } from "../shared/contracts";
import { followUpEdit, followUpGet, followUpRewrite } from "../shared/follow-up-edit-rpc";
import type { FollowUpRow } from "../shared/panel.ts";
import {
  applyDayPreset, DAY_LABEL, DEFAULT_SCHEDULE_TIME, editScheduleTurnsOn, expandDays, FOLLOW_UP_DAYS, isCliFlagText, hintsToSend, normalizeLocalTime, parseSubjectNumber, parseUntilDate, serializeDays, toggleDay,
  diffChanged, lineDiff, proposalProblem, type FollowUpDay, type RewriteProposal,
} from "./follow-ups";
import { useT } from "./i18n";
import { Btn, InlineError, INPUT_FONT_COMPACT, MONO, msg, Press, Sheet, Skeleton, Switch, useUi } from "./kit";
import { useEnter } from "./motion";
import { radius, space, type } from "./tokens";

function Field({ label, error, children }: { label: string; error?: string | null; children: ReactNode }) {
  const { c } = useUi();
  return (
    <View style={{ gap: space[1] }}>
      <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: c.foreground }}>{label}</Text>
      {children}
      {error ? <InlineError text={error} /> : null}
    </View>
  );
}

function inputStyle(c: ReturnType<typeof useUi>["c"], compact: boolean, touch: boolean, invalid: boolean, mono = false) {
  return {
    alignSelf: "stretch" as const,
    minHeight: touch ? 44 : 36,
    paddingHorizontal: space[3],
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: invalid ? c.statusDanger : c.border,
    backgroundColor: c.surface0,
    color: c.foreground,
    fontSize: compact ? INPUT_FONT_COMPACT : type.body.fontSize,
    ...(mono ? { fontFamily: MONO } : null),
  };
}

// Schedule controls shared by Add follow-up (with the optional switch) and Edit schedule (always active).
function ScheduleFields({ enabled, onEnabledChange, days, onDaysChange, time, onTimeChange, daysError, timeError, disabled, resetKey }: {
  enabled: boolean;
  onEnabledChange?: (on: boolean) => void;
  days: readonly FollowUpDay[];
  onDaysChange: (next: FollowUpDay[]) => void;
  time: string;
  onTimeChange: (next: string) => void;
  daysError?: string | null;
  timeError?: string | null;
  disabled?: boolean;
  resetKey: string;
}) {
  const { c, compact, touch } = useUi();
  const t = useT();
  const selected = new Set(days);
  return (
    <View style={{ gap: space[3] }}>
      {onEnabledChange ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space[2] }}>
          <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: c.foreground }}>{t("followUp.form.schedule")}</Text>
          <Switch value={enabled} onValueChange={onEnabledChange} label={t("followUp.form.schedule")} disabled={disabled} />
        </View>
      ) : null}
      {enabled ? (
        <>
          <Field label={t("followUp.form.days")} error={daysError}>
            <View style={{ flexDirection: "row", gap: space[1] }}>
              {FOLLOW_UP_DAYS.map((day) => {
                const on = selected.has(day);
                return (
                  <Press key={day} accessibilityRole="button" accessibilityLabel={t(DAY_LABEL[day])} accessibilityState={{ selected: on }} disabled={disabled}
                    onPress={() => onDaysChange(toggleDay(days, day))}
                    style={{
                      flex: 1, minWidth: 0, minHeight: touch ? 44 : 32, paddingHorizontal: space[1], borderRadius: radius.control,
                      alignItems: "center", justifyContent: "center",
                      backgroundColor: on ? c.accent : c.surface2,
                    }}>
                    <Text numberOfLines={1} style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: on ? c.accentForeground : c.foreground }}>
                      {t(DAY_LABEL[day])}
                    </Text>
                  </Press>
                );
              })}
            </View>
            <View style={{ flexDirection: "row", gap: space[1], marginTop: space[1] }}>
              <Btn kind="quiet" disabled={disabled} label={t("followUp.days.daily")} a11y={t("followUp.days.dailyA11y")} onPress={() => onDaysChange(applyDayPreset("daily"))} />
              <Btn kind="quiet" disabled={disabled} label={t("followUp.days.weekdays")} a11y={t("followUp.days.weekdaysA11y")} onPress={() => onDaysChange(applyDayPreset("weekdays"))} />
            </View>
          </Field>
          <Field label={t("followUp.form.localTime")} error={timeError}>
            <TextInput key={resetKey} defaultValue={time} onChangeText={onTimeChange} accessibilityLabel={t("followUp.form.localTime")}
              placeholder={DEFAULT_SCHEDULE_TIME} placeholderTextColor={c.foregroundMuted} autoCapitalize="none" autoCorrect={false}
              style={inputStyle(c, compact, touch, !!timeError, true)} />
          </Field>
        </>
      ) : null}
    </View>
  );
}

type AddFormFields = { title: string; subject: string; question: string; scheduleOn: boolean; days: readonly FollowUpDay[]; time: string };

function textFieldError(raw: string, requiredKey: "followUp.error.titleRequired" | "followUp.error.questionRequired", t: ReturnType<typeof useT>): string | null {
  if (!raw.trim()) return t(requiredKey);
  if (isCliFlagText(raw)) return t("followUp.error.flagPrefix");
  return null;
}

function addFormErrors(f: AddFormFields, submitted: boolean, t: ReturnType<typeof useT>) {
  if (!submitted) return { titleError: null, subjectError: null, questionError: null, daysError: null, timeError: null };
  const parsedSubject = parseSubjectNumber(f.subject);
  const normalizedTime = normalizeLocalTime(f.time);
  const serializedDays = serializeDays(f.days);
  return {
    titleError: textFieldError(f.title, "followUp.error.titleRequired", t),
    subjectError: !parsedSubject.ok ? t("followUp.error.subjectInvalid") : null,
    questionError: textFieldError(f.question, "followUp.error.questionRequired", t),
    daysError: f.scheduleOn && !serializedDays ? t("followUp.error.daysRequired") : null,
    timeError: f.scheduleOn && !normalizedTime ? t("followUp.error.timeInvalid") : null,
  };
}

function buildAddPayload(f: AddFormFields) {
  const title = f.title.trim();
  const question = f.question.trim();
  const subject = parseSubjectNumber(f.subject);
  if (!title || !question || isCliFlagText(title) || isCliFlagText(question) || !subject.ok) return null;
  const schedule = f.scheduleOn ? { at: normalizeLocalTime(f.time), days: serializeDays(f.days) } : null;
  if (schedule && (!schedule.at || !schedule.days)) return null;
  return {
    title,
    question,
    ...(subject.value !== undefined ? { subject: subject.value } : {}),
    ...(schedule?.at && schedule.days ? { at: schedule.at, days: schedule.days } : {}),
  };
}

// The toast after an add: plain, or with the outcome of the trial run.
function addedKey(tryNow: boolean, queued: boolean): "followUp.added" | "followUp.addedTrialQueued" | "followUp.addedTrialRefused" {
  if (!tryNow) return "followUp.added";
  return queued ? "followUp.addedTrialQueued" : "followUp.addedTrialRefused";
}

export function AddFollowUpSheet({ repo, initialSubject, initialTitle, onAdded, onClose }: {
  repo: string;
  initialSubject?: number;
  initialTitle?: string;
  onAdded(id: string): void;
  onClose(): void;
}) {
  const { c, compact, touch, reduceMotion } = useUi();
  const t = useT();
  const toast = useToast();
  const add = useRpc(followUpAdd);
  const enter = useEnter(true, { appear: true, distance: 12, reduceMotion });
  const [title, setTitle] = useState(initialTitle ?? "");
  const [subject, setSubject] = useState(initialSubject !== undefined ? String(initialSubject) : "");
  const [question, setQuestion] = useState("");
  const [scheduleOn, setScheduleOn] = useState(true);
  const [days, setDays] = useState<FollowUpDay[]>(() => applyDayPreset("daily"));
  const [time, setTime] = useState(DEFAULT_SCHEDULE_TIME);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const draftKey = `${initialSubject ?? ""}:${initialTitle ?? ""}`;
  const fields: AddFormFields = { title, subject, question, scheduleOn, days, time };
  const check = addFormErrors(fields, submitted, t);

  // `tryNow` also queues one trial report run. A refusal (a pause, no quota) keeps the new record and shows its reason.
  const submit = async (tryNow: boolean) => {
    setSubmitted(true);
    setFailure(null);
    const payload = buildAddPayload(fields);
    if (!payload) return;
    setBusy(true);
    try {
      const res = await add({ repo, ...payload, ...(tryNow ? { try: true } : {}) });
      const key = addedKey(tryNow, res.trial?.queued === true);
      toast.show(t(key, { title: payload.title, why: res.trial?.why ?? "" }), { variant: "success" });
      onAdded(res.id);
    } catch (e) {
      setFailure(msg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title={t("followUp.add.title")} open onOpenChange={(o) => { if (!o && !busy) onClose(); }}
      contentContainerStyle={{ gap: space[4] }}
      footer={(
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="quiet" disabled={busy} label={t("common.cancel")} a11y={t("common.cancel")} onPress={onClose} />
          <Btn kind="secondary" disabled={busy} label={t("followUp.add.tryNow")} a11y={t("followUp.add.tryNowA11y")} onPress={() => void submit(true)} />
          <Btn kind="accent" disabled={busy} state={busy ? "busy" : undefined} label={t("followUp.add.submit")} a11y={t("followUp.add.submitA11y")} onPress={() => void submit(false)} />
        </View>
      )}>
      <Animated.View style={[enter.style, { gap: space[4] }]}>
        <Field label={t("followUp.form.title")} error={check.titleError}>
          <TextInput key={draftKey} autoFocus={!touch} defaultValue={title} onChangeText={setTitle} accessibilityLabel={t("followUp.form.title")}
            autoCapitalize="none" autoCorrect={false} style={inputStyle(c, compact, touch, !!check.titleError)} />
        </Field>
        <Field label={t("followUp.form.subject")} error={check.subjectError}>
          <TextInput key={draftKey} defaultValue={subject} onChangeText={setSubject} accessibilityLabel={t("followUp.form.subject")}
            placeholder={t("followUp.form.subjectPlaceholder")} placeholderTextColor={c.foregroundMuted} keyboardType="numeric" autoCapitalize="none" autoCorrect={false}
            style={inputStyle(c, compact, touch, !!check.subjectError)} />
        </Field>
        <Field label={t("followUp.form.question")} error={check.questionError}>
          <TextInput multiline numberOfLines={3} defaultValue={question} onChangeText={setQuestion}
            accessibilityLabel={t("followUp.form.question")} placeholder={t("followUp.form.questionPlaceholder")} placeholderTextColor={c.foregroundMuted}
            style={{
              alignSelf: "stretch", minHeight: 88, padding: space[3], borderRadius: radius.control, borderWidth: 1,
              borderColor: check.questionError ? c.statusDanger : c.border, backgroundColor: c.surface0, color: c.foreground,
              fontSize: compact ? INPUT_FONT_COMPACT : type.body.fontSize, textAlignVertical: "top",
            }} />
        </Field>
        <ScheduleFields enabled={scheduleOn} onEnabledChange={setScheduleOn} days={days} onDaysChange={setDays} time={time} onTimeChange={setTime}
          daysError={check.daysError} timeError={check.timeError} disabled={busy} resetKey={draftKey} />
        {failure ? <InlineError text={failure} /> : null}
      </Animated.View>
    </Sheet>
  );
}

export function EditScheduleSheet({ repo, row, onSaved, onClose }: {
  repo: string;
  row: FollowUpRow;
  onSaved(): void;
  onClose(): void;
}) {
  const { c, reduceMotion } = useUi();
  const t = useT();
  const toast = useToast();
  const saveSchedule = useRpc(followUpSchedule);
  const enter = useEnter(true, { appear: true, distance: 12, reduceMotion });
  const [days, setDays] = useState<FollowUpDay[]>(() => expandDays(row.schedule?.days));
  const [time, setTime] = useState(row.schedule?.time ?? DEFAULT_SCHEDULE_TIME);
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const normalizedTime = normalizeLocalTime(time);
  const serializedDays = serializeDays(days);
  const daysError = submitted && !serializedDays ? t("followUp.error.daysRequired") : null;
  const timeError = submitted && !normalizedTime ? t("followUp.error.timeInvalid") : null;

  const submit = async () => {
    setSubmitted(true);
    setFailure(null);
    if (!serializedDays || !normalizedTime) return;
    setBusy(true);
    try {
      await saveSchedule({ repo, id: row.id, at: normalizedTime, days: serializedDays });
      toast.show(t("followUp.scheduleSaved", { title: row.title }), { variant: "success" });
      onSaved();
    } catch (e) {
      setFailure(msg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title={t("followUp.editSchedule.title")} open onOpenChange={(o) => { if (!o && !busy) onClose(); }}
      contentContainerStyle={{ gap: space[4] }}
      footer={(
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="quiet" disabled={busy} label={t("common.cancel")} a11y={t("common.cancel")} onPress={onClose} />
          <Btn kind="accent" disabled={busy} state={busy ? "busy" : undefined} label={t("followUp.editSchedule.save")} a11y={t("followUp.editSchedule.saveA11y")} onPress={() => void submit()} />
        </View>
      )}>
      <Animated.View style={[enter.style, { gap: space[4] }]}>
        <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{row.title}</Text>
        <ScheduleFields enabled days={days} onDaysChange={setDays} time={time} onTimeChange={setTime}
          daysError={daysError} timeError={timeError} disabled={busy} resetKey={row.id} />
        {editScheduleTurnsOn(row) ? (
          <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>
            {t("followUp.editSchedule.turnsOnNote")}
          </Text>
        ) : null}
        {failure ? <InlineError text={failure} /> : null}
      </Animated.View>
    </Sheet>
  );
}

type EditFields = { title: string; subject: string; question: string; hints: string; until: string };

function buildEditPayload(f: EditFields, hints: string[]) {
  const title = f.title.trim();
  const question = f.question.trim();
  const subject = parseSubjectNumber(f.subject);
  const until = parseUntilDate(f.until);
  if (!title || !question || isCliFlagText(title) || isCliFlagText(question) || !subject.ok || !until.ok || hints.some(isCliFlagText)) return null;
  return { title, question, subject: subject.value ?? null, hints, until: until.value };
}

// The text of each input: what the user typed, or the stored value.
function editFieldsOf(rec: { title: string; question: string; subject: number | null; hints: string[]; until: string | null }, draft: Partial<EditFields>): EditFields {
  return {
    title: draft.title ?? rec.title,
    subject: draft.subject ?? (rec.subject !== null ? String(rec.subject) : ""),
    question: draft.question ?? rec.question,
    hints: draft.hints ?? rec.hints.join("\n"),
    until: draft.until ?? rec.until ?? "",
  };
}

function editErrors(f: EditFields, hints: readonly string[], t: ReturnType<typeof useT>): EditErrors {
  return {
    title: textFieldError(f.title, "followUp.error.titleRequired", t),
    subject: !parseSubjectNumber(f.subject).ok ? t("followUp.error.subjectInvalid") : null,
    question: textFieldError(f.question, "followUp.error.questionRequired", t),
    hints: hints.some(isCliFlagText) ? t("followUp.error.flagPrefix") : null,
    until: !parseUntilDate(f.until).ok ? t("followUp.error.untilInvalid") : null,
  };
}

// Edit follow-up: the sheet loads the record with `apm.follow-up.get` and saves all five fields with `apm.follow-up.edit`.
// A refusal of the command (an older kit with no `follow-up edit`) shows inline and the sheet stays open.
export function EditFollowUpSheet({ repo, row, fromMissing = false, onSaved, onClose }: {
  repo: string;
  row: Pick<FollowUpRow, "id" | "title">;
  // Opened from a `follow-up-missing` card: the rewrite agent also gets the items of the card.
  fromMissing?: boolean;
  onSaved(): void;
  onClose(): void;
}) {
  const { reduceMotion } = useUi();
  const t = useT();
  const toast = useToast();
  const read = useRpc(followUpGet);
  const save = useRpc(followUpEdit);
  const rewriteRpc = useRpc(followUpRewrite);
  const enter = useEnter(true, { appear: true, distance: 12, reduceMotion });
  const record = useQuery({ queryKey: ["apm", "follow-up", repo, row.id], queryFn: () => read({ repo, id: row.id }), gcTime: 0, retry: false });
  const [draft, setDraft] = useState<Partial<EditFields>>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [instruction, setInstruction] = useState("");
  const [rewriting, setRewriting] = useState(false);
  const [rewriteFailure, setRewriteFailure] = useState<string | null>(null);
  const [proposal, setProposal] = useState<RewriteOffer | null>(null);
  // The inputs are uncontrolled: a new `version` mounts them again with the text of the draft.
  const [version, setVersion] = useState(0);
  const fields = record.data ? editFieldsOf(record.data, draft) : null;
  const set = (key: keyof EditFields) => (v: string) => setDraft((d) => ({ ...d, [key]: v }));
  const hints = record.data ? hintsToSend(record.data.hints, draft.hints) : [];
  const errors = fields && submitted ? editErrors(fields, hints, t) : {};

  // Nothing here saves: the proposal only waits beside the fields until Accept puts it into them, and Save stays the only write.
  const rewrite = async () => {
    if (!fields || !instruction.trim() || rewriting) return;
    setRewriting(true);
    setRewriteFailure(null);
    const before = { question: fields.question, hints: hints.join("\n"), draftQuestion: draft.question, draftHints: draft.hints };
    try {
      const out = await rewriteRpc({ repo, id: row.id, instruction: instruction.trim(), question: fields.question, hints, fromMissing });
      setProposal({ question: out.question.trim(), hints: out.hints.map((h) => h.trim()).filter(Boolean), before, accepted: false });
    } catch (e) {
      setRewriteFailure(msg(e));
    } finally {
      setRewriting(false);
    }
  };
  const accept = () => {
    if (!proposal || proposalProblem(proposal)) return;
    setDraft((d) => ({ ...d, question: proposal.question, hints: proposal.hints.join("\n") }));
    setVersion((v) => v + 1);
    setProposal({ ...proposal, accepted: true });
  };
  const discard = () => {
    // After Accept, Discard puts the text from before back; before Accept it only drops the proposal.
    if (proposal?.accepted) {
      setDraft(({ question: _q, hints: _h, ...rest }) => ({ ...rest, ...(proposal.before.draftQuestion !== undefined ? { question: proposal.before.draftQuestion } : {}), ...(proposal.before.draftHints !== undefined ? { hints: proposal.before.draftHints } : {}) }));
      setVersion((v) => v + 1);
    }
    setProposal(null);
  };

  const submit = async () => {
    if (!fields) return;
    setSubmitted(true);
    setFailure(null);
    const payload = buildEditPayload(fields, hints);
    if (!payload) return;
    setBusy(true);
    try {
      await save({ repo, id: row.id, ...payload });
      toast.show(t("followUp.edit.saved", { title: payload.title }), { variant: "success" });
      onSaved();
    } catch (e) {
      setFailure(msg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title={t("followUp.edit.title")} open onOpenChange={(o) => { if (!o && !busy) onClose(); }}
      contentContainerStyle={{ gap: space[4] }}
      footer={(
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
          <Btn kind="quiet" disabled={busy} label={t("common.cancel")} a11y={t("common.cancel")} onPress={onClose} />
          <Btn kind="accent" disabled={busy || !fields} state={busy ? "busy" : undefined} label={t("followUp.edit.save")} a11y={t("followUp.edit.saveA11y", { title: row.title })} onPress={() => void submit()} />
        </View>
      )}>
      <Animated.View style={[enter.style, { gap: space[4] }]}>
        {record.isError ? <InlineError text={msg(record.error)} onRetry={() => void record.refetch()} retryLabel={t("common.retry")} /> : null}
        {record.isPending ? <Skeleton h={160} /> : null}
        {fields ? (
          <RewriteBox instruction={instruction} onInstruction={setInstruction} busy={rewriting} disabled={busy} onRewrite={() => void rewrite()}
            failure={rewriteFailure} proposal={proposal} onAccept={accept} onDiscard={discard} />
        ) : null}
        {fields ? <EditFieldsForm key={version} fields={fields} errors={errors} onChange={set} /> : null}
        {failure ? <InlineError text={failure} /> : null}
      </Animated.View>
    </Sheet>
  );
}

type EditErrors = Partial<Record<keyof EditFields, string | null>>;

// A proposal of the rewrite with the text it was made against (and the draft values to restore on Discard after Accept).
type RewriteOffer = RewriteProposal & { before: { question: string; hints: string; draftQuestion?: string; draftHints?: string }; accepted: boolean };

function DiffBlock({ label, before, after }: { label: string; before: string; after: string }) {
  const { c } = useUi();
  const t = useT();
  const lines = lineDiff(before, after);
  const look = {
    add: { word: t("followUp.rewrite.added"), mark: "+ ", color: c.statusSuccess },
    del: { word: t("followUp.rewrite.removed"), mark: "- ", color: c.statusDanger },
    same: { word: t("followUp.rewrite.kept"), mark: "  ", color: c.foregroundMuted },
  };
  return (
    <View style={{ gap: space[1] }}>
      <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foregroundMuted }}>{label}</Text>
      {diffChanged(lines) ? lines.map((l, i) => (
        <Text key={i} accessibilityLabel={`${look[l.kind].word}: ${l.text}`}
          style={{ fontFamily: MONO, fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: look[l.kind].color }}>
          {`${look[l.kind].mark}${l.text}`}
        </Text>
      )) : <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{t("followUp.rewrite.unchanged")}</Text>}
    </View>
  );
}

// The instruction box and the proposal of the AI rewrite. The proposal shows as a change against the text it was made from.
function RewriteBox({ instruction, onInstruction, busy, disabled, onRewrite, failure, proposal, onAccept, onDiscard }: {
  instruction: string; onInstruction(v: string): void; busy: boolean; disabled: boolean; onRewrite(): void; failure: string | null;
  proposal: RewriteOffer | null; onAccept(): void; onDiscard(): void;
}) {
  const { c, compact } = useUi();
  const t = useT();
  const problem = proposal ? proposalProblem(proposal) : null;
  return (
    <View style={{ gap: space[2] }}>
      <Field label={t("followUp.rewrite.instruction")}>
        <TextInput multiline numberOfLines={2} defaultValue={instruction} onChangeText={onInstruction} editable={!busy} accessibilityLabel={t("followUp.rewrite.instruction")}
          placeholder={t("followUp.rewrite.placeholder")} placeholderTextColor={c.foregroundMuted} style={multilineStyle(c, compact, false, 56)} />
      </Field>
      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Btn kind="secondary" icon="Sparkles" label={t("followUp.rewrite.run")} a11y={t("followUp.rewrite.runA11y")} state={busy ? "busy" : undefined}
          disabled={busy || disabled || !instruction.trim()} onPress={onRewrite} />
      </View>
      {failure ? <InlineError text={failure} /> : null}
      {proposal ? (
        <View style={{ gap: space[3], padding: space[3], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0 }}>
          <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: c.foreground }}>
            {proposal.accepted ? t("followUp.rewrite.accepted") : t("followUp.rewrite.proposal")}
          </Text>
          <DiffBlock label={t("followUp.form.question")} before={proposal.before.question} after={proposal.question} />
          <DiffBlock label={t("followUp.form.hints")} before={proposal.before.hints} after={proposal.hints.join("\n")} />
          {problem ? <InlineError text={t(problem === "questionRequired" ? "followUp.error.questionRequired" : "followUp.error.flagPrefix")} /> : null}
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space[2] }}>
            <Btn kind="quiet" label={t("followUp.rewrite.discard")} a11y={t("followUp.rewrite.discardA11y")} disabled={disabled} onPress={onDiscard} />
            {proposal.accepted ? null : <Btn kind="accent" label={t("followUp.rewrite.accept")} a11y={t("followUp.rewrite.acceptA11y")} disabled={disabled || !!problem} onPress={onAccept} />}
          </View>
        </View>
      ) : null}
    </View>
  );
}

// The five inputs of Edit follow-up. They are uncontrolled (`defaultValue`) and mount once the record has loaded.
function EditFieldsForm({ fields, errors, onChange }: { fields: EditFields; errors: EditErrors; onChange(key: keyof EditFields): (v: string) => void }) {
  const { c, compact, touch } = useUi();
  const t = useT();
  return (
    <>
      <Field label={t("followUp.form.title")} error={errors.title}>
        <TextInput defaultValue={fields.title} onChangeText={onChange("title")} accessibilityLabel={t("followUp.form.title")}
          autoCapitalize="none" autoCorrect={false} style={inputStyle(c, compact, touch, !!errors.title)} />
      </Field>
      <Field label={t("followUp.form.subject")} error={errors.subject}>
        <TextInput defaultValue={fields.subject} onChangeText={onChange("subject")} accessibilityLabel={t("followUp.form.subject")}
          placeholder={t("followUp.form.subjectPlaceholder")} placeholderTextColor={c.foregroundMuted} keyboardType="numeric" autoCapitalize="none" autoCorrect={false}
          style={inputStyle(c, compact, touch, !!errors.subject)} />
      </Field>
      <Field label={t("followUp.form.question")} error={errors.question}>
        <TextInput multiline numberOfLines={3} defaultValue={fields.question} onChangeText={onChange("question")} accessibilityLabel={t("followUp.form.question")}
          style={multilineStyle(c, compact, !!errors.question, 88)} />
      </Field>
      <Field label={t("followUp.form.hints")} error={errors.hints}>
        <TextInput multiline numberOfLines={3} defaultValue={fields.hints} onChangeText={onChange("hints")} accessibilityLabel={t("followUp.form.hints")}
          placeholder={t("followUp.form.hintsPlaceholder")} placeholderTextColor={c.foregroundMuted} autoCapitalize="none"
          style={multilineStyle(c, compact, !!errors.hints, 72)} />
      </Field>
      <Field label={t("followUp.form.until")} error={errors.until}>
        <TextInput defaultValue={fields.until} onChangeText={onChange("until")} accessibilityLabel={t("followUp.form.until")}
          placeholder={t("followUp.form.untilPlaceholder")} placeholderTextColor={c.foregroundMuted} autoCapitalize="none" autoCorrect={false}
          style={inputStyle(c, compact, touch, !!errors.until, true)} />
      </Field>
    </>
  );
}

function multilineStyle(c: ReturnType<typeof useUi>["c"], compact: boolean, invalid: boolean, minHeight: number) {
  return {
    alignSelf: "stretch" as const, minHeight, padding: space[3], borderRadius: radius.control, borderWidth: 1,
    borderColor: invalid ? c.statusDanger : c.border, backgroundColor: c.surface0, color: c.foreground,
    fontSize: compact ? INPUT_FONT_COMPACT : type.body.fontSize, textAlignVertical: "top" as const,
  };
}
