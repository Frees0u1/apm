// The APM view's two 24 h lists beside the runs (docs/design.md section 9.3): Backlog promotions and relayed instructions.
import { useState } from "react";
import { Text, View } from "react-native";
import { ago, type Narrative, type Promotion, type Relay, type WatchFact } from "../shared/contracts";
import { Group, Row, Title } from "./panel-kit";
import { open, TABULAR, useUi } from "./kit";
import { space, type } from "./tokens";
import { useNow } from "./useNow";

const issueUrl = (repo: string, n: number) => `https://github.com/${repo}/issues/${n}`;

// Recent Backlog promotions (24 h): shows why the engine started Backlog work (rank inputs and quota note).
export function Promotions({ repo, items }: { repo: string; items: Promotion[] | null }) {
  const { c } = useUi();
  const now = useNow(1000);
  if (!items?.length) return null;
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Promoted from Backlog" count={items.length} />
      <Group>
        {items.map((p, i) => {
          const meta = [p.why, p.quota].filter(Boolean).join(" · ");
          const a11y = `${p.title ? `#${p.issue} ${p.title}` : `#${p.issue}`}${p.why ? `, ${p.why}` : ""}. Open on GitHub`;
          return (
            <Row key={`${p.issue}-${p.at}`} first={i === 0} label={a11y} onPress={() => open(issueUrl(repo, p.issue))}
              icon="ArrowUpFromLine" title={`#${p.issue}${p.title ? ` ${p.title}` : ""}`} meta={meta}
              right={<Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(p.at, now)}</Text>} />
          );
        })}
      </Group>
    </View>
  );
}

// Instructions relayed to an implementer in the last 24 h (`apm-flow say`): who relayed what, and when.
export function Relays({ repo, items }: { repo: string; items: Relay[] | null }) {
  const { c } = useUi();
  const now = useNow(1000);
  if (!items?.length) return null;
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Relayed" count={items.length} />
      <Group>
        {items.map((r, i) => {
          const meta = [r.relayedBy ?? r.origin, r.text].filter(Boolean).join(" · ");
          return (
            <Row key={`${r.issue}-${r.at}`} first={i === 0} label={`#${r.issue}, relayed by ${r.relayedBy ?? r.origin ?? "unknown"}: ${r.text}. Open on GitHub`}
              onPress={() => open(issueUrl(repo, r.issue))} icon="MessageSquare" title={`#${r.issue}`} meta={meta}
              right={<Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(r.at, now)}</Text>} />
          );
        })}
      </Group>
    </View>
  );
}

// The standby supervisor's status in plain words (apm-flow supervisor say), then what the engine sees now (the watch
// facts the supervisor was briefed on). Left out when the supervisor said nothing and nothing is stuck.
export function SupervisorSays({ narrative, facts }: { narrative: Narrative | null; facts: WatchFact[] }) {
  const { c } = useUi();
  const now = useNow(1000);
  const [openKey, setOpenKey] = useState<Set<string>>(() => new Set());
  if (!narrative && !facts.length) return null;
  const parts = narrative ? [["Now", narrative.now], ["Stuck", narrative.stuck], ["Needs you", narrative.needs]] as const : [];
  const toggle = (key: string) => setOpenKey((s) => { const n = new Set(s); if (!n.delete(key)) n.add(key); return n; });
  // A pressed row shows the full title and one line of detail: a narrative row its time and sender, a fact its kind, its
  // issue or PR and how long it has stood.
  const said = narrative ? [ago(narrative.at, now), narrative.by].filter(Boolean).join(" · ") : "";
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Supervisor" right={narrative ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(narrative.at, now)}</Text> : undefined} />
      <Group>
        {parts.map(([label, text], i) => {
          const key = `say:${label}`;
          const expanded = openKey.has(key);
          return (
            <Row key={key} first={i === 0} expanded={expanded} onPress={() => toggle(key)} label={`${label}: ${text}`} icon={label === "Now" ? "Activity" : label === "Stuck" ? "OctagonAlert" : "Hand"} title={text} meta={expanded ? `${label} · ${said}` : label} />
          );
        })}
        {facts.map((f, i) => {
          const key = `fact:${f.key}`;
          const expanded = openKey.has(key);
          const ref = f.pr ? `PR #${f.pr}` : f.issue ? `#${f.issue}` : null;
          const meta = expanded ? [f.kind, ref, f.since ? `since ${ago(f.since, now)}` : null].filter(Boolean).join(" · ") : undefined;
          return <Row key={key} first={!parts.length && i === 0} expanded={expanded} onPress={() => toggle(key)} label={f.text} icon="Eye" title={f.text} meta={meta} />;
        })}
      </Group>
    </View>
  );
}
