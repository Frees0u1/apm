// The supervisor panel for the APM view (docs/design.md section 9.3).
import { useState } from "react";
import { Text, View } from "react-native";
import { ago, type Narrative, type WatchFact } from "../shared/contracts";
import { saysNothing } from "./engine-text";
import { useT } from "./i18n";
import { Group, Row, Title } from "./panel-kit";
import { TABULAR, useUi } from "./kit";
import { space, type } from "./tokens";
import { useNow } from "./useNow";

// The standby supervisor's status in plain words (apm-flow supervisor say), then what the engine sees now (the watch
// facts the supervisor was briefed on). Left out when the supervisor said nothing and nothing is stuck.
export function SupervisorSays({ narrative, facts }: { narrative: Narrative | null; facts: WatchFact[] }) {
  const { c } = useUi();
  const t = useT();
  const now = useNow(1000);
  const [openKey, setOpenKey] = useState<Set<string>>(() => new Set());
  if (!narrative && !facts.length) return null;
  const all = narrative ? [
    ["now", "engine.supervisorSays.now", narrative.now],
    ["stuck", "engine.supervisorSays.stuck", narrative.stuck],
    ["needs", "engine.supervisorSays.needsYou", narrative.needs],
  ] as const : [];
  // Parts with no content fold into one muted row that lists their labels.
  const parts = all.filter(([, , text]) => !saysNothing(text));
  const empty = all.filter(([, , text]) => saysNothing(text)).map(([, labelKey]) => t(labelKey));
  const nothing = empty.length ? `${t("engine.supervisorSays.nothing")} · ${empty.join(", ")}` : null;
  const toggle = (key: string) => setOpenKey((s) => { const n = new Set(s); if (!n.delete(key)) n.add(key); return n; });
  // A pressed row shows the full title and one line of detail: a narrative row its time and sender, a fact its kind, its
  // issue or PR and how long it has stood.
  const said = narrative ? [ago(narrative.at, now, t), narrative.by].filter(Boolean).join(" · ") : "";
  return (
    <View style={{ gap: space[2] }}>
      <Title text={t("common.supervisor")} right={narrative ? <Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(narrative.at, now, t)}</Text> : undefined} />
      <Group>
        {parts.map(([id, labelKey, text], i) => {
          const label = t(labelKey);
          const key = `say:${id}`;
          const expanded = openKey.has(key);
          return (
            <Row key={key} first={i === 0} expanded={expanded} onPress={() => toggle(key)} label={`${label}: ${text}`} icon={id === "now" ? "Activity" : id === "stuck" ? "OctagonAlert" : "Hand"} title={label} meta={expanded ? `${text} · ${said}` : text} />
          );
        })}
        {nothing ? <Row key="say:nothing" first={!parts.length} label={nothing} icon="Check" title={nothing} /> : null}
        {facts.map((f, i) => {
          const key = `fact:${f.key}`;
          const expanded = openKey.has(key);
          const ref = f.pr ? `PR #${f.pr}` : f.issue ? `#${f.issue}` : null;
          const meta = expanded ? [f.kind, ref, f.since ? t("engine.supervisorSays.since", { ago: ago(f.since, now, t) }) : null].filter(Boolean).join(" · ") : undefined;
          return <Row key={key} first={!parts.length && !nothing && i === 0} expanded={expanded} onPress={() => toggle(key)} label={f.text} icon="Eye" title={f.text} meta={meta} />;
        })}
      </Group>
    </View>
  );
}
