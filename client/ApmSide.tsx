// Runtime (9.3.6) and recent webhook activity for the APM view.
import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import {
  ago, boardChanges, holdRelease, holdWho, runtimeAction, runtimeExtend, runtimeRelease, runtimeWhat, splitHolds, untilText,
  type FeedGateState, type RuntimeEntry,
} from "../shared/contracts";
import { sameName } from "../shared/helpers.mjs";
import { answered } from "./answered";
import { useLockedAct, type Act } from "./act";
import { surfaceLocked } from "./kept-locks";
import { useBoardSubscription } from "./board-subscription";
import { FeedGate } from "./FeedGate";
import { OldDataMark } from "./OldDataMark";
import { useT } from "./i18n";
import { useBoardTimeZone } from "./language";
import { Btn, InlineError, open, Skeleton, TABULAR, useUi } from "./kit";
import { Group, Row, Title } from "./panel-kit";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";
import { useWebhookStatus } from "./useWebhookStatus";

// Runtime (9.3.6): pauses, holds, deferrals, rules and overrides, with reason, author and expiry. Expired entries stay
// ten minutes, struck through, without actions.
export function Runtime({ repo, entries: serverEntries, error, gate, a: actIn }: { repo: string; entries: RuntimeEntry[] | null; error: string | null; gate?: FeedGateState; a: Act }) {
  const { c } = useUi();
  const t = useT();
  const timeZone = useBoardTimeZone();
  // On kept data +1 h and Release are off: the end time is computed from a kept `until` (client/kept-locks.ts).
  const a = useLockedAct(actIn, surfaceLocked("runtime", { runtime: gate }));
  const release = useRpc(runtimeRelease);
  const extend = useRpc(runtimeExtend);
  const now = useNow();
  // Release hides the entry and +1 h moves its expiry at once, until the engine snapshot agrees (client/answered.ts).
  useSyncExternalStore(answered.subscribe, answered.version);
  useEffect(() => { if (serverEntries) answered.settleRuntime(repo, serverEntries, error); }, [repo, serverEntries, error]);
  if (!serverEntries) return <View style={{ gap: space[2] }}><Title text={t("engine.runtime.title")} /><FeedGate gate={gate} what={t("engine.runtime.what")} skeleton={<Skeleton h={88} r={radius.panel} />} /></View>;
  const all = answered.overlayRuntime(repo, serverEntries);
  const { holds, rest: entries } = splitHolds(all);
  const actions = (e: RuntimeEntry) => (
    <>
      {typeof e.until === "string" ? <Btn kind="quiet" label={t("engine.runtime.extendHour")} a11y={t("engine.runtime.extendHourA11y", { what: runtimeWhat(e, t) })} disabled={!!a.busy || a.locked} onPress={() => { if (a.stillLocked()) return; const to = new Date(Date.parse(e.until as string) + 3600_000).toISOString(); const id = answered.extend(repo, e.id, to); void a.act(e.id, () => extend({ repo, id: e.id, for: to }), undefined, () => answered.drop(id)); }} /> : null}
      <Btn kind="quiet" label={runtimeAction(e, t)} a11y={`${runtimeAction(e, t)}: ${runtimeWhat(e, t)}`} disabled={!!a.busy || a.locked}
        onPress={() => { if (a.stillLocked()) return; const id = answered.release(repo, e.id); void a.act(e.id, () => release({ repo, id: e.id }), undefined, () => answered.drop(id)); }} />
    </>
  );
  return (
    <View style={{ gap: space[4] }}>
      <OldDataMark gate={gate} what={t("engine.runtime.what")} />
      {holds.length ? (
        <View style={{ gap: space[2] }}>
          <Title text={t("engine.runtime.holds")} count={holds.length} />
          <Group>
            {holds.map((e, i) => (
              <Row key={e.id} first={i === 0} icon="Pause" title={[runtimeWhat(e, t), e.title].filter(Boolean).join(" · ")}
                meta={[e.reason, holdWho(e, t)].filter(Boolean).join(" · ")} right={actions(e)}>
                <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{holdRelease(e, now, t, timeZone)}</Text>
              </Row>
            ))}
          </Group>
        </View>
      ) : null}
      <View style={{ gap: space[2] }}>
        <Title text={t("engine.runtime.title")} count={entries.filter((e) => !e.expired).length} />
        {error ? <InlineError text={error} /> : null}
        {!entries.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("engine.runtime.empty")}</Text> : (
          <Group>
            {entries.map((e, i) => (
              <Row key={e.id} first={i === 0} icon={e.kind === "override" ? "SlidersHorizontal" : "Pause"} iconColor={e.kind === "override" && !e.expired ? c.statusWarning : undefined}
                title={runtimeWhat(e, t)} strike={e.expired} tag={e.kind}
                meta={[e.reason, e.expired ? t("engine.runtime.expired") : untilText(e.until, now, t, timeZone), t("engine.runtime.by", { who: e.by })].filter(Boolean).join(" · ")}
                right={e.expired ? undefined : actions(e)} />
            ))}
          </Group>
        )}
      </View>
    </View>
  );
}

// The newest webhook deliveries for this repository (the ring behind apm.webhook.status). Hidden while the listener is off.
export function RecentActivity({ repo }: { repo: string }) {
  const { c } = useUi();
  const t = useT();
  const q = useWebhookStatus();
  useBoardSubscription(boardChanges, {}, (e) => { if (!e.repo || sameName(e.repo, repo)) void q.refetch(); });
  const now = useNow(1000);
  if (!q.data?.listening) return null;
  const rows = q.data.recent.filter((r) => sameName(r.repo, repo));
  return (
    <View style={{ gap: space[2] }}>
      <Title text={t("engine.activity.title")} count={rows.length} />
      {!rows.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{t("engine.activity.empty")}</Text> : (
        <Group>
          {rows.map((r, i) => (
            <Row key={`${r.at}-${i}`} first={i === 0} onPress={r.target !== null ? () => open(`https://github.com/${repo}/issues/${r.target}`) : undefined} label={r.target !== null ? t("engine.activity.openGithubA11y", { target: r.target }) : undefined}
              icon="Webhook" title={r.target !== null ? `${r.event} #${r.target}` : r.event}
              right={<Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(r.at, now, t)}</Text>} />
          ))}
        </Group>
      )}
    </View>
  );
}
