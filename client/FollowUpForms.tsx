// Add follow-up and Edit schedule sheets (docs/design.md section 12). Each submits one `apm-flow follow-up` command
// through server/apm.ts and keeps no local store of its own.
import { useRpc } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Animated, Text, View } from "react-native";
import { followUpAdd, followUpSchedule } from "../shared/contracts";
import type { FollowUpRow } from "../shared/panel.ts";
import {
  applyDayPreset, DAY_LABEL, DEFAULT_SCHEDULE_TIME, editScheduleTurnsOn, expandDays, FOLLOW_UP_DAYS, isCliFlagText, normalizeLocalTime, parseSubjectNumber, serializeDays, toggleDay,
  type FollowUpDay,
} from "./follow-ups";
import { useT } from "./i18n";
import { Btn, InlineError, INPUT_FONT_COMPACT, MONO, msg, Press, Sheet, Switch, useUi } from "./kit";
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
