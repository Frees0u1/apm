// Needs you (docs/design.md 9.3.1): the cards at the top of the Reviews tab. It reads nothing itself: the Reviews tab hands it
// one inbox and engine status per repository, and every action is an RPC that names the card's own repository.
import { useRpc } from "@getpaseo/plugin/client";
import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { ago, decideRpc, engineTickNow, holdMeta, holdTitle, inboxItems, permissionRespond, refText, type EngineStatus, type Inbox, type InboxItem } from "../shared/contracts";
import { Group, Meta, Row, Title, useAct } from "./Apm";
import { Btn, InlineError, MONO, Skeleton, useUi } from "./kit";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";

// Card titles per decision kind (an ask is titled by its worker in the card); the question stays as the body sentence.
const KIND_TITLES: Record<string, string> = { "implementer-handoff": "Move to another model", stalled: "Stalled", quota: "Weekly quota" };

// One repository's inbox and engine status, as the Reviews tab hands them to Needs you.
export type NeedsSource = { repo: string; inbox: Inbox | null; status: EngineStatus | null; error?: string | null };
type NeedsCard = { src: NeedsSource; it: InboxItem };

// Every row has an icon, one sentence and its action. Nothing to show (no cards, no error, nothing loading) renders nothing.
export function NeedsYou(p: { sources: NeedsSource[]; openAgent?: (agentId: string) => void; canOpenReview(repo: string, pr: number): boolean; onOpenReview(repo: string, pr: number): void }) {
  const { c, compact } = useUi();
  const toast = useToast();
  const a = useAct(toast);
  const decide = useRpc(decideRpc);
  const respond = useRpc(permissionRespond);
  const tick = useRpc(engineTickNow);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [confirmDrop, setConfirmDrop] = useState<string | null>(null);
  const [noteFor, setNoteFor] = useState<{ key: string; option: string } | null>(null);
  const [note, setNote] = useState("");
  const now = useNow(1000);
  const multi = p.sources.length > 1;
  const items: NeedsCard[] = p.sources.flatMap((src) => (src.inbox ? inboxItems(src.inbox) : []).map((it) => ({ src, it })));
  // A source that failed to read: its inbox says so, or its subscription failed before the first event.
  const errors = p.sources.map((s) => ({ repo: s.repo, error: s.inbox?.error ?? (s.inbox ? null : s.error ?? null) })).filter((s) => s.error);
  if (!items.length && !errors.length && p.sources.every((s) => s.inbox)) return null;
  if (!items.length && !errors.length) return <View style={{ gap: space[2] }}><Title text="Needs you" /><Skeleton h={88} r={radius.panel} /></View>;
  const shown = compact && !more ? items.slice(0, 2) : items;
  const busy = a.busy;
  const strong = (t: string) => <Text style={{ fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{t}</Text>;
  const actions = (children: ReactNode) => <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space[2], paddingLeft: space[7] - space[1] }}>{children}</View>;
  const row = ({ src, it }: NeedsCard, i: number) => {
    const repo = src.repo;
    const key = `${repo}:${it.key}`;
    // A card names its repository when the board lists several; every action passes its own repository explicitly.
    const tagged = (meta: string) => (multi ? [repo, meta].filter(Boolean).join(" · ") : meta);
    const pr = it.kind === "mergeHold" ? it.entry.pr : "pr" in it ? it.pr : 0;
    const open = <Btn kind="quiet" label="Open in Reviews" a11y={`Open PR #${pr} in Reviews`} disabled={!p.canOpenReview(repo, pr)} onPress={() => p.onOpenReview(repo, pr)} />;
    const verifier = src.status?.panel?.capacity.find((x) => x.role === "verifier");
    const full = !!verifier && verifier.active >= verifier.max;
    if (it.kind === "permission") {
      const q = it.ask;
      const who = `${refText(q.ref, q.role)} ${q.role}`;
      const always = confirm === key;
      return (
        <Row key={key} first={i === 0} icon="ShieldQuestion" iconColor={c.statusDanger}
          title={<>{strong(`${who} asks to run`)}{q.subject ? <Text selectable style={{ fontFamily: MONO, fontSize: type.meta.fontSize, color: c.foreground, backgroundColor: c.surface2, borderRadius: 4, paddingHorizontal: 4 }}>{q.subject}</Text> : null}</>}
          meta={tagged([q.provider, q.model, q.at ? `waiting ${ago(q.at, now).replace(" ago", "")}` : null, q.rule ? `rule ${q.rule}` : null].filter(Boolean).join(" · "))}>
          {actions(<>
            <Btn kind="danger" label="Deny" a11y={`Deny: ${q.subject}`} disabled={!!busy} onPress={() => void a.act(key, () => respond({ repo, run: q.run, request: q.request, answer: "deny" }), "Denied")} />
            <Btn kind="secondary" label="Allow once" a11y={`Allow once: ${q.subject}`} disabled={!!busy} onPress={() => void a.act(key, () => respond({ repo, run: q.run, request: q.request, answer: "once" }), "Allowed once")} />
            {/* A script-like command has no pattern worth remembering: only Deny and Allow once. */}
            {q.pattern === null ? null : (
              <Btn kind={always ? "accent" : "secondary"} label={always ? `Allow ${q.pattern ?? q.subject} in all profiles` : "Always allow"} a11y={always ? `Confirm: always allow ${q.pattern} for the ${q.role} in all profiles` : `Always allow: ${q.pattern}`} disabled={!!busy}
                onPress={() => {
                  if (!always) return setConfirm(key);
                  setConfirm(null);
                  void a.act(key, () => respond({ repo, run: q.run, request: q.request, answer: "always" }), `Allowed for ${q.role} in all profiles`);
                }} />
            )}
            {always ? <Btn kind="quiet" label="Cancel" a11y="Cancel" onPress={() => setConfirm(null)} /> : null}
          </>)}
        </Row>
      );
    }
    if (it.kind === "decision") {
      const d = it.decision;
      const f = d.facts;
      const facts = f ? [`original ${f.original ?? "-"}`, `proposed ${f.proposed ?? "-"}`, `quota ${f.quota ?? "unknown"}`].join(" · ") : null;
      const rec = d.recommendation;
      // One primary button (the overseer's recommendation when it made one) plus an "Other actions" menu.
      // Giving the work up is never the one-click answer: it sits under Other actions and asks to confirm.
      const primary = (rec && rec.option !== "drop" && d.options.find((o) => o.id === rec.option)) || d.options[0];
      const rest = d.options.filter((o) => o !== primary);
      const menuOpen = openMenu === key;
      // An option that needs a note opens a note field first; Send stays off until the note has text.
      const noting = noteFor?.key === key ? d.options.find((o) => o.id === noteFor.option) : undefined;
      const answer = (o: (typeof d.options)[number]) => {
        if (o.needsNote) {
          setNote("");
          return setNoteFor({ key, option: o.id });
        }
        void a.act(key, () => decide({ repo, id: d.id, option: o.id }), `${d.id}: ${o.label}`);
      };
      const role = d.context?.role ?? null;
      const who = d.kind === "ask" ? `${refText(d.ref, role ?? undefined)} ${role ?? "worker"} asks` : [KIND_TITLES[d.kind] ?? "Decision", refText(d.ref)].filter(Boolean).join(" · ");
      return (
        <Row key={key} first={i === 0} icon={d.maintainerOnly ? "ShieldAlert" : "CircleHelp"} iconColor={d.maintainerOnly ? c.statusWarning : c.foreground}
          title={strong(who)}
          meta={tagged([`decision ${d.id}`, d.maintainerOnly ? "maintainer only" : null, ago(d.at, now)].filter(Boolean).join(" · "))}>
          <View style={{ paddingLeft: space[7] - space[1], gap: 2 }}>
            <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{d.question}</Text>
            {facts ? <Meta text={facts} /> : null}
            {f?.failure ? <Meta text={["failed", f.failure.summary, f.failure.error, f.failure.run ? `run ${f.failure.run}` : null, f.failure.report].filter(Boolean).join(" · ")} /> : null}
            {rec ? <Meta text={`${rec.by ? `${rec.by.startsWith("overseer") ? "Overseer" : rec.by[0].toUpperCase() + rec.by.slice(1)} recommends` : "Recommended"} ${rec.option}: ${rec.why}`} /> : null}
            {d.options.map((o) => <Meta key={o.id} text={`${o.label}${o.maintainerOnly && !d.maintainerOnly ? " (yours only)" : ""}: ${o.effect}`} />)}
          </View>
          {actions(<>
            {primary ? <Btn kind="accent" label={primary.label} a11y={`Answer ${d.id}: ${primary.label}`} disabled={!!busy}
              onPress={() => answer(primary)} /> : null}
            {rest.length ? <Btn kind="secondary" label={menuOpen ? "Close" : "Other actions"} a11y={`Other actions for ${d.id}`} onPress={() => setOpenMenu(menuOpen ? null : key)} /> : null}
            {d.agentId && p.openAgent ? <Btn kind="quiet" label="Open chat" a11y={`Open chat for ${d.id}`} onPress={() => p.openAgent!(d.agentId!)} /> : null}
          </>)}
          {menuOpen ? actions(<>
            {rest.map((o) => o.id === "drop" && confirmDrop !== d.id
              ? <Btn key={o.id} kind="quiet" label={o.label} a11y={`Answer ${d.id}: ${o.label}`} disabled={!!busy} onPress={() => setConfirmDrop(d.id)} />
              : o.id === "drop"
                ? <Btn key={o.id} kind="danger" label={`${o.label}: close and release everything`} a11y={`Confirm ${d.id}: ${o.label}`} disabled={!!busy}
                  onPress={() => void a.act(key, () => decide({ repo, id: d.id, option: o.id }), `${d.id}: ${o.label}`)} />
                : <Btn key={o.id} kind="secondary" label={o.label} a11y={`Answer ${d.id}: ${o.label}`} disabled={!!busy}
                  onPress={() => answer(o)} />)}
          </>) : null}
          {noting ? (
            <View style={{ paddingLeft: space[7] - space[1], gap: space[2] }}>
              <TextInput key={`${key}:${noting.id}`} multiline autoFocus onChangeText={setNote} accessibilityLabel={`Note for ${d.id}: ${noting.label}`} placeholder={`${noting.label}: your answer`} textAlignVertical="top"
                style={{ minHeight: 64, padding: 10, borderRadius: 6, borderWidth: 1, borderColor: c.border, backgroundColor: c.surface0, color: c.foreground, fontSize: compact ? 16 : 14 }} />
              {actions(<>
                <Btn kind="accent" label="Send" a11y={`Send ${noting.label} for ${d.id}`} disabled={!!busy || !note.trim()}
                  onPress={() => void a.act(key, () => decide({ repo, id: d.id, option: noting.id, note: note.trim() }), `${d.id}: ${noting.label}`).then((ok) => { if (ok) { setNoteFor(null); setNote(""); } })} />
                <Btn kind="quiet" label="Cancel" a11y={`Cancel the note for ${d.id}`} onPress={() => { setNoteFor(null); setNote(""); }} />
              </>)}
            </View>
          ) : null}
        </Row>
      );
    }
    if (it.kind === "mergeHold") {
      const e = it.entry;
      return (
        <Row key={key} first={i === 0} icon="GitMerge" iconColor={c.statusWarning} title={strong(holdTitle(e))} meta={tagged(holdMeta(e))} right={open} />
      );
    }
    if (it.kind === "noVerdict") {
      return (
        <Row key={key} first={i === 0} icon="CircleDashed" title={strong(`PR #${it.pr} has no verdict and no verifier`)}
          meta={tagged([it.waiting ? `Verifier queued: ${it.waiting}` : "The engine starts one at the next free slot", verifier ? `verifier ${verifier.active}/${verifier.max} busy` : null, it.since ? ago(it.since, now) : null].filter(Boolean).join(" · "))}
          right={<Btn kind="secondary" label="Start now" a11y={full ? "Every verifier slot is busy; the engine starts it at the next free slot" : `Start a verifier for PR #${it.pr} now`} disabled={!!busy || full}
            onPress={() => void a.act(key, () => tick({ repo }), `The engine starts a verifier for PR #${it.pr} at its next tick`)} />} />
      );
    }
    return (
      <Row key={key} first={i === 0} icon="Eye" title={strong(`PR #${it.pr} Verdict:Pass${it.head ? ` at ${it.head}` : ""}`)} meta={tagged(`${it.title ? `${it.title} · ` : ""}waits for your approval`)} right={open} />
    );
  };
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Needs you" count={items.length} />
      {errors.map((s) => <InlineError key={s.repo} text={`Couldn't read what waits${multi ? ` in ${s.repo}` : ""}: ${s.error}`} />)}
      {items.length ? (
        <Group>
          {shown.map(row)}
          {shown.length < items.length ? (
            <Row onPress={() => setMore(true)} label="Show every item">
              <Meta text={`${items.length - shown.length} more · ${items.slice(shown.length).map(({ it: x }) => (x.kind === "noVerdict" ? `PR #${x.pr} no verdict` : x.kind === "mergeHold" ? `PR #${x.entry.pr} held` : x.kind === "review" ? `PR #${x.pr} to approve` : x.kind === "decision" ? x.decision.id : "permission")).join(", ")}`} />
            </Row>
          ) : null}
        </Group>
      ) : null}
    </View>
  );
}
