import { useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Text, View } from "react-native";
import { followUpMissingAnswer, followUpMissingGet } from "../shared/follow-up-missing-rpc";
import type { Decision } from "../shared/panel";
import { CardDiscussButton, CardDiscussError } from "./CardDiscussButton";
import { EditFollowUpSheet } from "./FollowUpForms";
import { CardActions, discussTrail, type CardEnv } from "./NeedsYou";
import { useT } from "./i18n";
import { Btn, InlineError, MONO, Press, Skeleton, msg, useUi } from "./kit";
import { Row } from "./panel-kit";
import { decisionTitleText } from "./recommendation";
import { SupervisorNote, useSupervisorRow } from "./SupervisorStatus";
import { radius, space, type } from "./tokens";

export function FollowUpMissingCard({ p, decision }: { p: CardEnv; decision: Decision }) {
  const key = JSON.stringify([p.repo, decision.id, decision.at, decision.context?.followUp]);
  return <MissingRequest key={key} p={p} decision={decision} />;
}

type MissingItem = typeof followUpMissingGet.output._output.items[number];

function ItemText({ item, label }: { item: MissingItem; label: string }) {
  const t = useT();
  const why = item.whyMsg ? t.message(item.whyMsg, item.why ?? "") : item.sandboxNote;
  const { c } = useUi();
  return (
    <View style={{ flex: 1, gap: space[1] }}>
      <Text style={{ fontFamily: MONO, color: c.foreground }}>{label}</Text>
      {item.reason ? <Text style={{ color: c.foregroundMuted }}>{item.reason}</Text> : null}
      {item.grantable ? <Text style={{ color: c.foregroundMuted }}>{t("needsYou.missing.count", { count: item.count7d })}</Text> : null}
      {why ? <Text style={{ color: c.statusWarning }}>{why}</Text> : null}
    </View>
  );
}

const titleOf = (decision: Decision, id: string | undefined, render: Parameters<typeof decisionTitleText>[1]) => decisionTitleText(decision, render) || id || decision.id;
const labelOf = (item: { pattern: string | null; shape: string }) => item.pattern ?? item.shape;

function MissingRequest({ p, decision }: { p: CardEnv; decision: Decision }) {
  const t = useT();
  const { c } = useUi();
  const sup = useSupervisorRow(p.status);
  const read = useRpc(followUpMissingGet);
  const write = useRpc(followUpMissingAnswer);
  const cache = useQueryClient();
  const id = decision.context?.followUp;
  const repo = p.repo;
  const queryKey = ["apm", "missing", repo, id, decision.id, decision.at];
  const list = useQuery({
    queryKey, enabled: !!id, retry: false, gcTime: 0, staleTime: Infinity,
    queryFn: () => read({ repo, id: id! }),
  });
  const [selected, setSelected] = useState<string[]>([]);
  const [editing, setEditing] = useState(false);
  const [failure, setFailure] = useState<string>();
  const items = list.data?.items ?? [];
  const disabled = p.locked || !!p.busy || editing || list.isFetching || !!list.error;
  const title = titleOf(decision, id, t.message);
  const answer = (choice: { allow: string[] } | { ignore: string }) => {
    if (!id || disabled) return;
    setFailure(undefined);
    void p.a.act(p.cardKey, async () => {
      const result = await write({ repo, id, ...choice });
      cache.setQueryData(queryKey, { followUp: id, items: result.left });
      setSelected([]);
      return {};
    }, undefined, (message) => {
      setFailure(message);
      setSelected([]);
      void list.refetch();
    }).then(() => {
      // The CLI may have written the entry before the reply failed validation.
      if ("allow" in choice) void cache.invalidateQueries({ queryKey: ["apm", "permissions", repo] });
    });
  };
  if (list.data && !items.length) return null;
  const notice = () => {
    if (!id) return <InlineError text={t("needsYou.missing.update")} />;
    if (list.error) return <InlineError text={msg(list.error)} onRetry={() => void list.refetch()} />;
    return <Skeleton h={88} r={radius.card} />;
  };
  return (
    <Row first={p.first} icon="TriangleAlert" iconColor={c.statusWarning} tag={p.tag} {...sup}
      title={p.strong(title)} meta={p.tagged(id ?? decision.id)}>
      <SupervisorNote p={p} />
      {!id || list.error || !list.data ? <>{notice()}<CardDiscussError p={p} /><CardActions discuss={discussTrail(p, <CardDiscussButton p={p} subject={title} />)} /></> : (
        <>
          <View style={{ gap: space[2], paddingLeft: space[7] - space[1] }}>
            {items.map((item) => {
              const checked = selected.includes(item.key);
              const label = labelOf(item);
              const description = <ItemText item={item} label={label} />;
              return (
                <View key={item.key} style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
                  {item.grantable ? (
                    <Press accessibilityLabel={label} accessibilityRole="checkbox" accessibilityState={{ checked, disabled }} disabled={disabled}
                      style={{ flex: 1, flexDirection: "row", gap: space[2], alignItems: "center" }}
                      onPress={() => setSelected((keys) => keys.includes(item.key) ? keys.filter((key) => key !== item.key) : [...keys, item.key])}>
                      <Text style={{ color: c.foreground, fontSize: type.title.lineHeight }}>{checked ? "☑" : "☐"}</Text>
                      {description}
                    </Press>
                  ) : description}
                  <Btn kind="quiet" label={t("needsYou.missing.ignore")} a11y={t("needsYou.missing.ignoreItem", { label })}
                    disabled={disabled} onPress={() => answer({ ignore: item.key })} />
                </View>
              );
            })}
            {failure ? <InlineError text={failure} /> : null}
            <CardDiscussError p={p} />
          </View>
          <CardActions
            primary={
              <>
                {items.some((item) => item.grantable) ? (
                  <Btn kind="accent" label={t("needsYou.missing.allow")} a11y={t("needsYou.missing.allow")}
                    disabled={disabled || !selected.length} onPress={() => answer({ allow: selected })} />
                ) : null}
                <Btn kind="secondary" label={t("needsYou.missing.edit")} a11y={t("needsYou.missing.edit")}
                  disabled={disabled} onPress={() => setEditing(true)} />
              </>
            }
            discuss={discussTrail(p, <CardDiscussButton p={p} subject={title} />)}
          />
        </>
      )}
      {editing && id ? <EditFollowUpSheet repo={repo} row={{ id, title }} fromMissing onSaved={() => setEditing(false)} onClose={() => setEditing(false)} /> : null}
    </Row>
  );
}
