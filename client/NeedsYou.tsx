// Needs you (docs/design.md 9.3.1): the cards at the top of the For you tab. It reads nothing itself: the For you tab hands it
// the server's Needs you model per repository (`apm.for-you`, with the answered cards left out), and every action is an
// RPC that names the card's own repository. The items, their order and their categories are the server's.
import { useRpc } from "@getpaseo/plugin/client";
import { answered } from "./answered";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { useKept } from "./kept";
import { Text, View } from "react-native";
import { actorText, ago, decideRpc, discussDecision, holdMeta, holdTitle, permissionRespond, prCardMeta, refText } from "../shared/contracts";
import type { ForYouItem, SupervisorCardStatus, SupervisorHandled } from "../shared/panel.ts";
import { useAct, type Act } from "./act";
import { FeedRetry } from "./FeedGate";
import { CATEGORY_TAG, filterNeeds, hideNoteForMark, needsFilter, showLegacySupervisorNote, SUPERVISOR_STATUS_TAG, sumCounts, supervisorTagLabel, type NeedsFilter } from "./needs-you";
import type { ForYouShown } from "./RepoEngines";
import { Group, Meta, Row, Title } from "./panel-kit";
import { Btn, Chip, IconButton, INPUT_FONT_COMPACT, InlineError, MONO, Press, Skeleton, useUi } from "./kit";
import { confirmKey, isArmed } from "./confirmKey";
import { useT } from "./i18n";
import { intakeButtonState } from "./intakeButtons";
import { decisionOptionParts, decisionQuestion, decisionTitleText, displayOptionLabel, groupDecisionOptions, recAttribution, type OptionPart, type Rec } from "./recommendation";
import { optical, radius, space, type } from "./tokens";
import { useConfirm } from "./useConfirm";
import { useNow } from "./useNow";

type Confirmer = ReturnType<typeof useConfirm>;

// Card titles per decision kind (an ask is titled by its worker in the card); the question stays as the body sentence.
const KIND_TITLES: Record<string, string> = { "implementer-handoff": "Move to another model", stalled: "Stalled", quota: "Weekly quota", "quota-handoff": "Quota wait", "rule-gap": "Rule gap", "host-fault": "Paseo connection" };

// The recommendation mark of one decision option: the attribution and the reason, shown one time under the marked
// option (or above the compact engine row with the option named). It renders nothing for any other option, and never for the close option.
function RecommendedMark({ rec, marked, option }: { rec: Rec; marked: boolean; option?: string }) {
  const { c } = useUi();
  if (!marked) return null;
  const attr = recAttribution(rec.by);
  const heading = option ? `${attr}${rec.by ? " " : ": "}${option}` : attr;
  return (
    <View accessible accessibilityLabel={`${heading}${rec.why ? `: ${rec.why}` : ""}`}
      style={{ flexDirection: "row", gap: space[1], alignItems: "flex-start" }}>
      <Icon name="Sparkles" size={14} color={c.accent} />
      <View style={{ flex: 1, gap: optical }}>
        <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foregroundMuted }}>{heading}</Text>
        {rec.why ? <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{rec.why}</Text> : null}
      </View>
    </View>
  );
}

// `seed`: the draft the edit form started from; the form is stale when the card's draft is no longer that one.
type IntakeState = { form: "edit" | "decline" | null; full: boolean; title: string; labels: string; body: string; note: string; seed: string };
const NO_INTAKE: IntakeState = { form: null, full: false, title: "", labels: "", body: "", note: "", seed: "" };
const draftSeed = (d: { title?: string | null; type?: string | null; labels?: string[]; body?: string | null }) => JSON.stringify([d.title ?? null, d.type ?? null, d.labels ?? [], d.body ?? null]);
// The body shows shortened on the card; a toggle shows all of it.
const BODY_PREVIEW = 280;
const labelList = (s: string) => s.split(",").map((l) => l.trim()).filter(Boolean);

// One repository's Needs you model (client/RepoEngines.tsx ForYouContext): `needsYou` is null before the first push,
// `error` is the push's own error, `feedError` why the subscription failed before its first push, `retry` opens it again.
export type NeedsSource = ForYouShown & { repo: string };
type NeedsCard = { src: NeedsSource; it: ForYouItem };

type Ask = Extract<ForYouItem, { kind: "permission" }>["ask"];
type Decision = Extract<ForYouItem, { kind: "decision" }>["decision"];
type Hold = Extract<ForYouItem, { kind: "mergeHold" }>["entry"];
type PrItem = Extract<ForYouItem, { kind: "pr" }>;
type Setter<T> = (next: T | ((prev: T) => T)) => void;
type Rpcs = { decide: ReturnType<typeof useDecideRpc>; discuss: ReturnType<typeof useDiscussRpc>; respond: ReturnType<typeof useRespondRpc> };
const useDecideRpc = () => useRpc(decideRpc);
const useDiscussRpc = () => useRpc(discussDecision);
const useRespondRpc = () => useRpc(permissionRespond);

// What every card gets from NeedsYou. The state lives in NeedsYou, not in the cards: one busy flag turns off the buttons of
// all cards, and what the user typed outlives a tab switch (client/kept.ts). A card reads and writes it through this object.
type CardEnv = Rpcs & {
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
  // A card names its repository when the board lists several; every action passes its own repository explicitly.
  tagged(meta: string): string;
  send(repo: string, key: string, fn: () => Promise<{ message?: string }>, done: string): Promise<boolean>;
  failure(repo: string, key: string): ReactNode;
  strong(t: string): ReactNode;
  actions(children: ReactNode): ReactNode;
  qSel: Record<string, Record<string, string[]>>; setQSel: Setter<Record<string, Record<string, string[]>>>;
  qText: Record<string, Record<string, string>>; setQText: Setter<Record<string, Record<string, string>>>;
  qReset: Record<string, Record<string, number>>; setQReset: Setter<Record<string, Record<string, number>>>;
  intake: Record<string, IntakeState>; setIntakeOf(key: string, patch: Partial<IntakeState> | null): void;
  confirm: Confirmer;
  openMenu: string | null; setOpenMenu: Setter<string | null>;
  openDetails: Record<string, boolean>; setOpenDetails: Setter<Record<string, boolean>>;
  confirmDrop: Confirmer;
  confirmClose: Confirmer;
  discussErrors: Record<string, string>; setDiscussErrors: Setter<Record<string, string>>; clearDiscussError(key: string): void;
  noteFor: { key: string; option: string } | null; setNoteFor: Setter<{ key: string; option: string } | null>;
  note: string; setNote: Setter<string>;
};

// The autopilot supervisor status of a card: a tag with an icon and its label, bordered in its color for the two states
// that need a look. The server derives the state; this only draws it.
function SupervisorStatusTag({ status }: { status: SupervisorCardStatus }) {
  const { c } = useUi();
  const t = SUPERVISOR_STATUS_TAG[status.state];
  const color = c[t.tone];
  return (
    <View accessible accessibilityLabel={supervisorTagLabel(status)} style={{ flexDirection: "row", alignItems: "center", gap: space[1], borderWidth: 1, borderColor: t.emphasis ? color : "transparent", borderRadius: radius.control, paddingHorizontal: space[1] }}>
      <Icon name={t.icon} size={12} color={color} />
      <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "500", color }}>{t.label}</Text>
    </View>
  );
}

// The Row props of a card's status: the tag beside the category tag, and the accent bar for Escalated and Failed.
function useSupervisorRow(status: SupervisorCardStatus | undefined) {
  const { c } = useUi();
  if (!status) return {};
  const t = SUPERVISOR_STATUS_TAG[status.state];
  return { statusTag: <SupervisorStatusTag status={status} />, accentColor: t.emphasis ? c[t.tone] : undefined };
}

// The note of the status, under the card's title line.
function SupervisorNote({ p }: { p: CardEnv }) {
  return p.status?.note ? <View style={{ paddingLeft: space[7] - space[1] }}><Meta text={p.status.note} /></View> : null;
}

const waitingMeta = (q: Ask, now: number) => [q.provider, q.model, q.at ? `waiting ${ago(q.at, now).replace(" ago", "")}` : null];

// A native question of a worker: one block for each question, with its options and a free-text answer.
function QuestionCard({ p, q }: { p: CardEnv; q: Ask }) {
  const { c, compact } = useUi();
  const { repo, busy, qSel, qText, qReset, setQSel, setQText, setQReset } = p;
  const sup = useSupervisorRow(p.status);
  const key = p.cardKey;
  const who = actorText(q.ref, q.role);
  const questions = q.question?.questions?.length
    ? q.question.questions
    : [{ question: q.subject || "Question", header: null, options: [], multiSelect: false, allowFreeText: true }];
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
      const next = multiSelect
        ? (list.includes(label) ? list.filter((x) => x !== label) : [...list, label])
        : [label];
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
      title={p.strong(`${who} asks`)}
      meta={p.tagged(waitingMeta(q, p.now).filter(Boolean).join(" · "))}>
      <SupervisorNote p={p} />
      <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
        {q.deliveryError ? (
          <InlineError text={`Delivery failed (${ago(q.deliveryError.at, p.now)}): ${q.deliveryError.message}. Retry below.`} />
        ) : null}
        {questions.map((item) => {
          const picked = sel[item.question] ?? [];
          const custom = txt[item.question] ?? "";
          return (
            <View key={item.question} style={{ gap: space[1] }}>
              {item.header ? <Meta text={item.header} /> : null}
              <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{item.question}</Text>
              {item.options.length ? (
                <View style={{ gap: space[1] }}>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
                    {item.options.map((opt) => {
                      const active = picked.includes(opt.label);
                      return (
                        <Btn key={opt.label} kind={active ? "accent" : "secondary"} label={item.multiSelect ? `${active ? "✓ " : ""}${opt.label}` : opt.label}
                          a11y={`${item.multiSelect ? "Toggle" : "Select"} ${opt.label} for ${item.question}`} disabled={!!busy}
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
                  accessibilityLabel={`Custom answer for ${item.question}`}
                  placeholder={item.multiSelect ? "Add a custom answer (optional)" : "Or type a custom answer"}
                  style={{ paddingHorizontal: space[2] + optical, paddingVertical: space[2], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize }}
                />
              ) : null}
            </View>
          );
        })}
      </View>
      {p.failure(repo, key)}
      {p.actions(<>
        <Btn kind="accent" label={q.deliveryError ? "Retry sending answer" : "Send answer"} a11y={`Send answer for ${who}`} disabled={!!busy || !ready}
          onPress={() => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "answer", answers: built }), "Answer sent").then((ok) => {
            if (ok) {
              setQSel((prev) => { const next = { ...prev }; delete next[key]; return next; });
              setQText((prev) => { const next = { ...prev }; delete next[key]; return next; });
            }
          })} />
        {q.agentId && p.openAgent ? <Btn kind="quiet" label="Open chat" a11y={`Open chat for ${who}`} onPress={() => p.openAgent!(q.agentId!)} /> : null}
      </>)}
    </Row>
  );
}

// The buttons of a held issue filing: File, Edit and Decline; the edit form's File edited and Cancel; the decline form's Send decline and Cancel.
function IntakeButtons({ p, q, d, st, stale }: { p: CardEnv; q: Ask; d: NonNullable<Ask["draft"]>; st: IntakeState; stale: boolean }) {
  const { repo, busy, setIntakeOf } = p;
  const key = p.cardKey;
  const who = actorText(q.ref, q.role);
  const body = d.body ?? "";
  const open = (form: "edit" | "decline") => setIntakeOf(key, form === "edit"
    ? { form, title: d.title ?? "", labels: (d.labels ?? []).join(", "), body, seed: draftSeed(d) }
    : { form });
  if (st.form === "edit") {
    const sendEdited = () => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "once", shown: d, draft: { title: st.title, labels: labelList(st.labels), body: st.body } }), "Filed with your edit").then((ok) => { if (ok) setIntakeOf(key, null); });
    return (
      <>
        <Btn kind="accent" label="File edited" a11y={`File ${who}'s issue with your edit`} disabled={!!busy || !st.title.trim() || stale} onPress={sendEdited} />
        <Btn kind="quiet" label="Cancel" a11y="Cancel the edit" onPress={() => setIntakeOf(key, null)} />
      </>
    );
  }
  if (st.form === "decline") {
    return (
      <>
        <Btn kind="danger" label="Send decline" a11y={`Decline ${who}'s issue`} disabled={!!busy}
          onPress={() => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "deny", ...(st.note.trim() ? { note: st.note.trim() } : {}) }), "Declined").then((ok) => { if (ok) setIntakeOf(key, null); })} />
        <Btn kind="quiet" label="Cancel" a11y="Cancel the decline" onPress={() => setIntakeOf(key, null)} />
      </>
    );
  }
  const can = intakeButtonState(d, !!busy);
  return (
    <>
      <Btn kind="accent" label="File" a11y={`File ${who}'s issue as it is`} disabled={!can.file} onPress={() => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "once", shown: d }), "Filed")} />
      <Btn kind="secondary" label="Edit" a11y={`Edit ${who}'s issue before filing`} disabled={!can.edit} onPress={() => open("edit")} />
      <Btn kind="danger" label="Decline" a11y={`Decline ${who}'s issue`} disabled={!can.decline} onPress={() => open("decline")} />
    </>
  );
}

// A worker asks to file an issue: the draft, its edit or decline form, and the buttons for each.
function IntakeCard({ p, q, d }: { p: CardEnv; q: Ask; d: NonNullable<Ask["draft"]> }) {
  const { c, compact } = useUi();
  const { setIntakeOf } = p;
  const sup = useSupervisorRow(p.status);
  const key = p.cardKey;
  const who = actorText(q.ref, q.role);
  const st = p.intake[key] ?? NO_INTAKE;
  const body = d.body ?? "";
  const long = body.length > BODY_PREVIEW;
  const field = (name: string, value: string | null | undefined) => (
    <View key={name} style={{ flexDirection: "row", gap: space[2] }}>
      <Text style={{ width: 64, fontSize: type.meta.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{name}</Text>
      <Text selectable style={{ flex: 1, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{value || "-"}</Text>
    </View>
  );
  const input = (label: string, value: string, onChange: (v: string) => void, multiline = false) => (
    <TextInput key={`${key}:${label}`} multiline={multiline} defaultValue={value} onChangeText={onChange} accessibilityLabel={label} textAlignVertical="top"
      style={{ paddingHorizontal: space[2] + optical, paddingVertical: space[2], borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize, ...(multiline ? { minHeight: 120 } : {}) }} />
  );
  const stale = st.form === "edit" && st.seed !== draftSeed(d);
  return (
    <Row first={p.first} icon="ShieldQuestion" iconColor={c.statusDanger} tag={p.tag} {...sup}
      title={p.strong(`${who} asks to file an issue`)}
      meta={p.tagged(waitingMeta(q, p.now).filter(Boolean).join(" · "))}>
      <SupervisorNote p={p} />
      <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
        {showLegacySupervisorNote(q.supervisor?.note, p.status) ? <Meta text={`Supervisor: ${q.supervisor!.note}`} /> : null}
        {d.error ? (
          <View style={{ gap: space[1] }}>
            <InlineError text={`The draft could not be read: ${d.error}`} />
            {q.subject ? <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground, backgroundColor: c.surface2, borderRadius: radius.control - optical, paddingHorizontal: space[1] }}>{q.subject}</Text> : null}
          </View>
        ) : (
          <View style={{ gap: space[1] }}>
            {field("Repository", d.repo)}
            {field("Title", d.title)}
            {field("Type", d.type)}
            {field("Labels", (d.labels ?? []).join(", "))}
            {field("Body", st.full || !long ? body : `${body.slice(0, BODY_PREVIEW)}…`)}
            {long ? <View style={{ flexDirection: "row" }}><Btn kind="quiet" label={st.full ? "Show less" : "Show all"} a11y={st.full ? "Show less of the body" : "Show all of the body"} expanded={st.full} onPress={() => setIntakeOf(key, { full: !st.full })} /></View> : null}
          </View>
        )}
        {stale ? <InlineError text="The draft changed since you started to edit. Cancel and edit the new draft." /> : null}
        {st.form === "edit" ? (
          <View style={{ gap: space[2] }}>
            {input("Title", st.title, (v) => setIntakeOf(key, { title: v }))}
            {input("Labels, separated by commas", st.labels, (v) => setIntakeOf(key, { labels: v }))}
            {input("Body", st.body, (v) => setIntakeOf(key, { body: v }), true)}
          </View>
        ) : null}
        {st.form === "decline" ? input(`Note for the decline (optional)`, st.note, (v) => setIntakeOf(key, { note: v }), true) : null}
        {!d.error && d.noEdit && st.form !== "decline" ? <Meta text={`Edit is off: ${d.noEdit}`} /> : null}
      </View>
      {p.failure(p.repo, key)}
      {p.actions(<IntakeButtons p={p} q={q} d={d} st={st} stale={stale} />)}
    </Row>
  );
}

// A worker asks to run a command: Deny, Allow once and, for a command with a pattern, Always allow behind its own confirmation.
function PermissionCard({ p, q }: { p: CardEnv; q: Ask }) {
  const { c } = useUi();
  const { repo, busy, confirm } = p;
  const sup = useSupervisorRow(p.status);
  const key = p.cardKey;
  const who = actorText(q.ref, q.role);
  const always = confirm.armed === key;
  return (
    <Row first={p.first} icon="ShieldQuestion" iconColor={c.statusDanger} tag={p.tag} {...sup}
      title={<>{p.strong(`${who} asks to run`)}{q.subject ? <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground, backgroundColor: c.surface2, borderRadius: radius.control - optical, paddingHorizontal: space[1] }}>{q.subject}</Text> : null}</>}
      meta={p.tagged([q.provider, q.model, q.at ? `waiting ${ago(q.at, p.now).replace(" ago", "")}` : null, q.rule ? `rule ${q.rule}` : null].filter(Boolean).join(" · "))}>
      <SupervisorNote p={p} />
      {showLegacySupervisorNote(q.supervisor?.note, p.status) ? <View style={{ paddingLeft: space[7] - space[1] }}><Meta text={`Supervisor: ${q.supervisor!.note}`} /></View> : null}
      {p.failure(repo, key)}
      {p.actions(<>
        <Btn kind="danger" label="Deny" a11y={`Deny: ${q.subject}`} disabled={!!busy} onPress={() => void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "deny" }), "Denied")} />
        <Btn kind="secondary" label="Allow once" a11y={`Allow once: ${q.subject}`} disabled={!!busy} onPress={() => void p.send(repo, key,() => p.respond({ repo, run: q.run, request: q.request, answer: "once" }), "Allowed once")} />
        {/* A script-like command has no pattern worth remembering: only Deny and Allow once. */}
        {q.pattern === null ? null : (
          <Btn kind={always ? "accent" : "secondary"} label={always ? `Allow ${q.pattern ?? q.subject} in all profiles` : "Always allow"} a11y={always ? `Confirm: always allow ${q.pattern} for the ${q.role} in all profiles` : `Always allow: ${q.pattern}`} disabled={!!busy}
            onPress={() => {
              if (confirm.press(key) !== "confirm") return;
              void p.send(repo, key, () => p.respond({ repo, run: q.run, request: q.request, answer: "always" }), `Allowed for ${q.role} in all profiles`);
            }} />
        )}
        {always ? <Btn kind="quiet" label="Cancel" a11y="Cancel" onPress={() => confirm.clear()} /> : null}
      </>)}
    </Row>
  );
}

// The title of a decision card: a hand-back and an ask name their issue or PR and the worker, any other kind its own title.
function decisionTitle(d: Decision, refLabel: string, role: string | null, title: string | null): string {
  if (d.kind === "ask" && role === "handback") return [refLabel, "Hand back"].filter(Boolean).join(" · ");
  if (d.kind === "ask") return refLabel ? `${refLabel} · ${role ?? "worker"} asks` : `${actorText(undefined, role ?? "worker")} asks`;
  return [KIND_TITLES[d.kind] ?? "Decision", refText(d.ref), title].filter(Boolean).join(" · ");
}

// A decision of the engine or an ask of a worker: the choices, then Show actions with a compact row of engine options.
function DecisionCard({ p, d }: { p: CardEnv; d: Decision }) {
  const { c, compact } = useUi();
  const t = useT();
  const { repo, busy, a, decide, discuss, openMenu, setOpenMenu, openDetails, setOpenDetails, confirmDrop, confirmClose, discussErrors, setDiscussErrors, clearDiscussError, noteFor, setNoteFor, note, setNote } = p;
  const sup = useSupervisorRow(p.status);
  const [openInfo, setOpenInfo] = useState<string | null>(null);
  const key = p.cardKey;
  const f = d.facts;
  const facts = d.kind !== "rule-gap" && d.kind !== "host-fault" && f ? [`original ${f.original ?? "-"}`, `proposed ${f.proposed ?? "-"}`, `quota ${f.quota ?? "unknown"}`].join(" · ") : null;
  const rec = d.recommendation;
  // Comparable choices stay open with their effect, pros and cons beside their own control. Fixed engine options
  // (Reply, Park, Give up, Use my session, Close issue as not planned) sit in one compact wrapping row under Show
  // actions, each with an Info button that reveals its effect line below the row. Close keeps its own confirmation
  // and is never the primary choice.
  const { choices, workflow, closeOption, primary } = groupDecisionOptions(d.options, rec?.option ?? null);
  const engineOptions = closeOption ? [...workflow, closeOption] : workflow;
  const openedEngineOption = openInfo ? engineOptions.find((o) => o.id === openInfo) ?? null : null;
  // The recommendation marks one rendered option and shows its reason one time under it, never on the close option.
  const marked = rec && rec.option !== closeOption?.id && [...choices, ...workflow].some((o) => o.id === rec.option) ? rec : null;
  const recommendedWorkflow = marked ? workflow.find((o) => o.id === marked.option) ?? null : null;
  const menuOpen = openMenu === key;
  const detailsOpen = Boolean(openDetails[key]);
  // An option that needs a note opens a note field first; Send stays off until the note has text.
  const noting = noteFor?.key === key ? d.options.find((o) => o.id === noteFor.option) : undefined;
  type DecisionOption = (typeof d.options)[number];
  const renderedLabel = (o: DecisionOption) => t.message(o.labelMsg, o.label);
  const renderedEffect = (o: DecisionOption) => t.message(o.effectMsg, o.effect);
  const answer = (o: DecisionOption) => {
    if (o.needsNote) {
      setNote("");
      return setNoteFor({ key, option: o.id });
    }
    void p.send(repo, key, () => decide({ repo, id: d.id, option: o.id }), `${d.id}: ${renderedLabel(o)}`);
  };
  // One choice and its control: the identifier plus label (an A to F or number id reads as `C. label`),
  // the effect, and the pros and cons when the record has them. An old record shows its effect only.
  const optionLabel = (o: DecisionOption) =>
    `${displayOptionLabel(o.id, renderedLabel(o))}${o.maintainerOnly && !d.maintainerOnly ? " (yours only)" : ""}`;
  // On compact widths the control sits below the option body instead of squeezing beside it.
  const optionRow = compact ? "column" as const : "row" as const;
  // On compact widths the option shows its label as a heading of its own, so the body leaves out the bold label line.
  const optionBody = (o: DecisionOption) => (
    <View style={{ flex: 1, gap: optical }}>
      {compact ? null : <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: c.foreground }}>{optionLabel(o)}</Text>}
      <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{renderedEffect(o)}</Text>
      {o.pros?.length ? o.pros.map((pro) => <Meta key={pro} text={`Pro: ${pro}`} />) : null}
      {o.cons?.length ? o.cons.map((con) => <Meta key={con} text={`Con: ${con}`} />) : null}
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
  const noteLabel = agentId ? "Agent ID" : `Note for ${d.id}: ${notingLabel}`;
  const who = decisionTitle(d, refLabel, role, title);
  const idLine = [`decision ${d.id}`, d.run ? `run ${d.run}` : null].filter(Boolean).join(" · ");
  const failureLine = f?.failure ? ["failed", f.failure.summary, f.failure.error, f.failure.run ? `run ${f.failure.run}` : null, f.failure.report].filter(Boolean).join(" · ") : null;
  // Built once; on compact widths these two sit under Show actions, on wide widths in the action row.
  const discussBtn = p.openAgent ? (
    <Btn
      kind="quiet"
      label="Start discussion"
      a11y={`Start discussion for ${d.id}`}
      disabled={!!busy}
      onPress={() => {
        clearDiscussError(key);
        void a.act(`${key}:discuss`, async () => {
          const res = await discuss({ repo, id: d.id });
          clearDiscussError(key);
          p.openAgent!(res.agentId);
          return {};
        }, "Discussion opened", (m) => setDiscussErrors((prev) => ({ ...prev, [key]: m })));
      }}
    />
  ) : null;
  const chatBtn = d.agentId && p.openAgent ? <Btn kind="quiet" label="Open chat" a11y={`Open chat for ${d.id}`} onPress={() => p.openAgent!(d.agentId!)} /> : null;
  const hasPanel = Boolean(workflow.length || closeOption || (compact && (discussBtn || chatBtn)));
  // The control of a workflow option: Give up asks to confirm first, then closes and releases everything.
  const workflowButton = (o: DecisionOption) => {
    const isRec = recommendedWorkflow?.id === o.id;
    const a11y = `Answer ${d.id}: ${optionLabel(o)}${isRec ? " (recommended)" : ""}, ${renderedEffect(o)}`;
    if (o.id !== "drop") return <Btn kind={isRec ? "accent" : "secondary"} label={optionLabel(o)} a11y={a11y} disabled={!!busy} onPress={() => answer(o)} />;
    if (!isArmed(confirmDrop.armed, repo, d.id)) return <Btn kind={isRec ? "accent" : "quiet"} label={optionLabel(o)} a11y={a11y} disabled={!!busy} onPress={() => confirmDrop.press(confirmKey(repo, d.id))} />;
    return (
      <Btn kind="danger" label={`${optionLabel(o)}: close and release everything`} a11y={`Confirm ${d.id}: ${optionLabel(o)}`} disabled={!!busy}
        onPress={() => { confirmDrop.clear(); void p.send(repo, key, () => decide({ repo, id: d.id, option: o.id }), `${d.id}: ${renderedLabel(o)}`); }} />
    );
  };
  // The control of Close issue as not planned: asks to confirm first, then sends the close decision.
  const closeButton = (o: DecisionOption) =>
    !isArmed(confirmClose.armed, repo, d.id)
      ? <Btn kind="quiet" label={optionLabel(o)} a11y={`Answer ${d.id}: ${optionLabel(o)}, ${renderedEffect(o)}`} disabled={!!busy} onPress={() => confirmClose.press(confirmKey(repo, d.id))} />
      : <Btn kind="danger" label={`Confirm: ${optionLabel(o)}`} a11y={`Confirm ${d.id}: ${optionLabel(o)}`} disabled={!!busy}
        onPress={() => { confirmClose.clear(); void p.send(repo, key, () => decide({ repo, id: d.id, option: o.id }), `${d.id}: ${renderedLabel(o)}`); }} />;
  return (
    <Row first={p.first} icon={d.maintainerOnly ? "ShieldAlert" : "CircleHelp"} iconColor={d.maintainerOnly ? c.statusWarning : c.foreground} tag={p.tag} {...sup}
      title={p.strong(who)}
      meta={p.tagged([d.maintainerOnly ? "maintainer only" : null, ago(d.at, p.now)].filter(Boolean).join(" · "))}>
      {/* An escalated status carries the recommendation's reason as its note. Hide it only when a visible choice shows the same reason. */}
      {hideNoteForMark(p.status?.note, marked, !!recommendedWorkflow) ? null : <SupervisorNote p={p} />}
      <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
        <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{question}</Text>
        {d.refused ? <InlineError text={`Last answer refused: ${d.refused}`} /> : null}
        {f?.failure?.denials?.length ? <Meta text={`broker denied: ${f.failure.denials.map((x) => `${x.shape} (${x.rule})`).join(", ")}`} /> : null}
        {renderOptions(choices, (o) => (
          <Btn kind={primary?.id === o.id ? "accent" : "secondary"} label={optionLabel(o)} a11y={`Answer ${d.id}: ${optionLabel(o)}, ${renderedEffect(o)}`} disabled={!!busy}
            onPress={() => answer(o)} />
        ))}
      </View>
      {p.failure(repo, key)}
      {discussErrors[key] ? <InlineError text={`Couldn't start discussion: ${discussErrors[key]}`} /> : null}
      {p.actions(<>
        {hasPanel ? <Btn kind="secondary" label={menuOpen ? "Hide actions" : "Show actions"} a11y={`${menuOpen ? "Hide" : "Show"} actions for ${d.id}`} onPress={() => { confirmDrop.clear(); confirmClose.clear(); setOpenMenu(menuOpen ? null : key); setOpenInfo(null); }} /> : null}
        <Btn kind="quiet" label={detailsOpen ? "Hide details" : "Details"} a11y={`${detailsOpen ? "Hide" : "Show"} details for ${d.id}`} onPress={() => setOpenDetails((prev) => ({ ...prev, [key]: !prev[key] }))} />
        {compact ? null : discussBtn}
        {compact ? null : chatBtn}
      </>)}
      {detailsOpen ? (
        <View style={{ paddingLeft: space[7] - space[1], gap: optical }}>
          <Meta text={idLine} />
          {facts ? <Meta text={facts} /> : null}
          {failureLine ? <Meta text={failureLine} /> : null}
        </View>
      ) : null}
      {menuOpen ? (
        <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
          {engineOptions.length ? (
            <View>
              {marked && recommendedWorkflow ? <View style={{ marginBottom: space[2] }}><RecommendedMark rec={marked} marked option={optionLabel(recommendedWorkflow)} /></View> : null}
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], alignItems: "center" }}>
                {engineOptions.map((o) => {
                  const infoOpen = openInfo === o.id;
                  return (
                    <View key={o.id} style={{ flexDirection: "row", alignItems: "center", gap: optical }}>
                      {o.id === closeOption?.id ? closeButton(o) : workflowButton(o)}
                      <IconButton icon="Info" label={`What ${optionLabel(o)} does`} expanded={infoOpen} onPress={() => setOpenInfo(infoOpen ? null : o.id)} />
                    </View>
                  );
                })}
              </View>
              <Text accessibilityLiveRegion="polite" style={openedEngineOption ? { fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted, marginTop: space[2] } : { height: 0, overflow: "hidden" }}>
                {openedEngineOption ? `${optionLabel(openedEngineOption)}: ${renderedEffect(openedEngineOption)}` : ""}
              </Text>
            </View>
          ) : null}
          {compact && (discussBtn || chatBtn) ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>{discussBtn}{chatBtn}</View> : null}
        </View>
      ) : null}
      {noting ? (
        <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
          <TextInput key={`${key}:${noting.id}`} multiline autoFocus defaultValue={note} onChangeText={setNote} accessibilityLabel={noteLabel} placeholder={agentId ? "Agent ID" : `${notingLabel}: your answer`} textAlignVertical="top"
            style={{ minHeight: 64, padding: space[2] + optical, borderRadius: radius.control, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? INPUT_FONT_COMPACT : type.title.fontSize }} />
          {p.actions(<>
            <Btn kind="accent" label="Send" a11y={`Send ${notingLabel} for ${d.id}`} disabled={!!busy || !note.trim()}
              onPress={() => void p.send(repo, key, () => decide({ repo, id: d.id, option: noting.id, note: note.trim() }), `${d.id}: ${notingLabel}`).then((ok) => { if (ok) { setNoteFor(null); setNote(""); } })} />
            <Btn kind="quiet" label="Cancel" a11y={`Cancel the note for ${d.id}`} onPress={() => { setNoteFor(null); setNote(""); }} />
          </>)}
        </View>
      ) : null}
    </Row>
  );
}

// A PR that waits on a merge hold: its title and a button that opens its review.
function MergeHoldCard({ p, e }: { p: CardEnv; e: Hold }) {
  const { c } = useUi();
  const open = <Btn kind="quiet" label="Open review" a11y={`Open review of PR #${e.pr}`} disabled={!p.canOpenReview(p.repo, e.pr)} onPress={() => p.onOpenReview(p.repo, e.pr)} />;
  const sup = useSupervisorRow(p.status);
  return <Row first={p.first} icon="GitMerge" iconColor={c.statusWarning} tag={p.tag} {...sup} title={p.strong(holdTitle(e))} meta={p.tagged(holdMeta(e))} right={open}><SupervisorNote p={p} /></Row>;
}

// A PR that waits on the maintainer's review: `#n title`, the server's reason and issue, and Review. The reason already covers a hold.
function PrCard({ p, it }: { p: CardEnv; it: PrItem }) {
  const { c } = useUi();
  const review = <Btn kind="secondary" label="Review" a11y={`Review PR #${it.pr}`} disabled={!p.canOpenReview(p.repo, it.pr)} onPress={() => p.onOpenReview(p.repo, it.pr)} />;
  const sup = useSupervisorRow(p.status);
  return <Row first={p.first} icon="GitPullRequest" iconColor={c.statusSuccess} tag={p.tag} {...sup} title={p.strong(`#${it.pr}${it.title ? ` ${it.title}` : ""}`)} meta={p.tagged(prCardMeta(it))} right={review}><SupervisorNote p={p} /></Row>;
}

// The one card of a Needs you item: a worker's question, a held issue filing or a command to run, a decision, a merge
// hold, or a PR to review.
function NeedsCardView({ p, it }: { p: CardEnv; it: ForYouItem }) {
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
  const sup = useSupervisorRow(h.supervisorStatus);
  const title = h.title ?? h.summary ?? h.key;
  return (
    <Row first={first} icon="CircleCheck" iconColor={c.statusSuccess} tag={CATEGORY_TAG[h.category]} {...sup}
      title={<Text numberOfLines={2} style={{ flexShrink: 1, fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foregroundMuted }}>{title}</Text>}
      meta={tagged([h.title && h.summary ? h.summary : null, h.supervisorStatus.note, ago(h.at, now)].filter(Boolean).join(" · "))} />
  );
}

// An item of the list: an active card, or a handled row after them.
type NeedsEntry = { card: NeedsCard } | { repo: string; h: SupervisorHandled };

// The short name of an item in the "N more" row of a compact list.
function itemName(it: ForYouItem): string {
  if (it.kind === "mergeHold") return `PR #${it.pr} held`;
  if (it.kind === "pr") return `PR #${it.pr}`;
  if (it.kind === "decision") return it.decision.id;
  return "permission";
}

// The filter row: All, then one chip per category that has items, each with its count (client/needs-you.ts).
function FilterRow({ chips, active, onPick }: { chips: { key: NeedsFilter; label: string; count: number }[]; active: NeedsFilter; onPick(key: NeedsFilter): void }) {
  return (
    <View accessibilityRole="tablist" accessibilityLabel="Filter Needs you" style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2] }}>
      {chips.map((chip) => (
        <Press key={chip.key} accessibilityRole="tab" accessibilityLabel={`${chip.label}, ${chip.count}`} accessibilityState={{ selected: active === chip.key }} aria-selected={active === chip.key}
          hover={false} hitSlop={6} onPress={() => onPick(chip.key)}>
          <Chip label={chip.label} count={chip.count} selected={active === chip.key} />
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
}) {
  const { c, compact } = useUi();
  const toast = useToast();
  const a = useAct(toast);
  const decide = useDecideRpc();
  const discuss = useDiscussRpc();
  const respond = useRespondRpc();
  const confirm = useConfirm(null);
  const [more, setMore] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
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
  useSyncExternalStore(answered.subscribe, answered.version);
  // A held issue filing's card: which form is open (edit or decline), the edit fields, the decline note and whether the
  // whole body shows. Kept per card like the other answers.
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
  const anyHandled = p.sources.some((s) => s.needsYou?.handled?.length);
  if (!all.length && !errors.length && !loaded) return <View style={{ gap: space[2] }}><Title text="Needs you" /><Skeleton h={88} r={radius.panel} /></View>;
  if (!all.length && !anyHandled && !errors.length) {
    return (
      <View accessible accessibilityLabel="Nothing needs you" style={{ flexDirection: "row", alignItems: "center", gap: space[2], minHeight: 28 }}>
        <Icon name="Check" size={16} color={c.statusSuccess} />
        <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>Nothing needs you</Text>
      </View>
    );
  }
  const entries: NeedsEntry[] = [...items.map((card) => ({ card })), ...handled];
  const shown = compact && !more ? entries.slice(0, 2) : entries;
  const busy = a.busy;
  // An answer takes its card out of Needs you at once (client/answered.ts); a refusal brings the card back with the server's message.
  const send = (repo: string, key: string, fn: () => Promise<{ message?: string }>, done: string) => {
    const id = answered.answer(repo, key.slice(repo.length + 1));
    const cardKey = key.slice(repo.length + 1);
    return a.act(key, fn, done, (m) => { answered.drop(id); answered.fail(repo, cardKey, m); });
  };
  const failure = (repo: string, key: string) => { const m = answered.failure(repo, key.slice(repo.length + 1)); return m ? <InlineError text={`Not sent: ${m}`} /> : null; };
  const strong = (t: string) => <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{t}</Text>;
  const actions = (children: ReactNode) => <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], paddingLeft: space[7] - space[1] }}>{children}</View>;
  // The one busy flag, the kept answers and their setters go to every card; the card brings its own repository and key.
  const shared = {
    decide, discuss, respond, now, busy, a, openAgent: p.openAgent, canOpenReview: p.canOpenReview, onOpenReview: p.onOpenReview,
    send, failure, strong, actions,
    qSel, setQSel, qText, setQText, qReset, setQReset, intake, setIntakeOf, confirm,
    openMenu, setOpenMenu, openDetails, setOpenDetails, confirmDrop, confirmClose,
    discussErrors, setDiscussErrors, clearDiscussError, noteFor, setNoteFor, note, setNote,
  };
  const row = (e: NeedsEntry, i: number) => {
    const repo = "card" in e ? e.card.src.repo : e.repo;
    const tagged = (meta: string) => (multi ? [repo, meta].filter(Boolean).join(" · ") : meta);
    if (!("card" in e)) return <HandledCard key={`${repo}:handled:${e.h.key}`} h={e.h} first={i === 0} tagged={tagged} now={now} />;
    const it = e.card.it;
    const cardKey = `${repo}:${it.key}`;
    const env: CardEnv = { ...shared, repo, cardKey, tag: CATEGORY_TAG[it.category], status: it.supervisorStatus, first: i === 0, tagged };
    return <NeedsCardView key={cardKey} p={env} it={it} />;
  };
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Needs you" count={total} />
      {filter.chips.length ? <FilterRow chips={filter.chips} active={filter.active} onPick={setSelected} /> : null}
      {errors.map((s) => {
        const text = `Couldn't read what waits${multi ? ` in ${s.repo}` : ""}: ${s.error}`;
        return s.retry ? <FeedRetry key={s.repo} text={text} what={`what waits in ${s.repo}`} onRetry={s.retry} /> : <InlineError key={s.repo} text={text} />;
      })}
      {entries.length ? (
        <Group>
          {shown.map(row)}
          {shown.length < entries.length ? (
            <Row onPress={() => setMore(true)} label="Show every item">
              <Meta text={`${entries.length - shown.length} more · ${entries.slice(shown.length).map((e) => ("card" in e ? itemName(e.card.it) : `handled: ${e.h.title ?? e.h.summary ?? e.h.key}`)).join(", ")}`} />
            </Row>
          ) : null}
        </Group>
      ) : null}
    </View>
  );
}
