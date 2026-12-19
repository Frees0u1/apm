// The side panels of the APM view: Providers (9.3.4), Runtime (9.3.6) and the recent webhook activity.
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import {
  ago, boardChanges, holdRelease, holdWho, providerPause, providerWord, runtimeAction, runtimeExtend, runtimeRelease, runtimeWhat, splitHolds, untilText, webhookStatus,
  type EngineStatus, type ProviderBlock, type RuntimeEntry,
} from "../shared/contracts";
import { answered } from "./answered";
import { VendorMark } from "./Agents";
import type { Act } from "./act";
import { Btn, InlineError, open, Skeleton, TABULAR, useUi } from "./kit";
import { providerMeta } from "./engine-text";
import { Group, Row, Title } from "./panel-kit";
import { QuotaMeters } from "./QuotaMeters";
import { radius, space, type } from "./tokens";
import { useNow } from "./useNow";
import { vendorOf } from "./vendor-icons";

// Providers (9.3.4): one block per provider in the active profile, plus any provider with running agents.
export function Providers({ data, repo, a }: { data: EngineStatus | null; repo: string; a: Act }) {
  const { c } = useUi();
  const pause = useRpc(providerPause);
  const now = useNow();
  // A Pause / Resume shows at once and stays until the engine snapshot agrees (client/answered.ts).
  useSyncExternalStore(answered.subscribe, answered.version);
  const live = data?.panel?.providers;
  useEffect(() => { if (live) answered.settlePauses(repo, live.map((x) => ({ name: x.name, paused: !!x.pause }))); }, [repo, live]);
  if (!data?.panel) return data ? null : <View style={{ gap: space[2] }}><Title text="Providers" /><Skeleton h={96} r={radius.panel} /></View>;
  const list = data.panel.providers.map((x) => answered.overlayProvider(repo, x));
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Providers" count={list.length} />
      {!list.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No provider in the active profile.</Text> : (
        <Group>
          {list.map((x, i) => (
            <ProviderRow key={x.name} x={x} first={i === 0} now={now} busy={!!a.busy}
              onToggle={() => {
                const id = !x.pause || x.pause.provider === x.name ? answered.pause(repo, x.name, !x.pause) : undefined; /* a pool-level pause (agy:gemini under agy) is not lifted by this Resume: wait for the snapshot */
                void a.act(`p:${x.name}`, () => pause({ repo, provider: x.name, pause: !x.pause }), undefined, () => answered.drop(id));
              }} />
          ))}
        </Group>
      )}
    </View>
  );
}

function ProviderRow({ x, first, now, busy, onToggle }: { x: ProviderBlock; first: boolean; now: number; busy: boolean; onToggle(): void }) {
  const { c } = useUi();
  const word = providerWord(x);
  const wordColor = word.tone === "warning" ? c.statusWarning : word.tone === "success" ? c.statusSuccess : c.foregroundMuted;
  const vendor = vendorOf(x.name);
  const meta = providerMeta(x, now);
  const verb = x.pause ? "Resume" : "Pause";
  return (
    <Row first={first}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
        {vendor ? <VendorMark vendor={vendor} size={16} /> : <Icon name="Cpu" size={16} color={c.foregroundMuted} />}
        <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.title.fontSize, lineHeight: type.title.lineHeight, fontWeight: "600", color: c.foreground }}>{x.name}</Text>
        {x.quota?.plan ? <Text numberOfLines={1} style={{ flexShrink: 1, paddingHorizontal: space[2], borderRadius: radius.pill, backgroundColor: c.surface2, fontSize: type.caption.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foregroundMuted }}>{x.quota.plan}</Text> : null}
        {word.text !== "allowed" ? <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: type.meta.fontSize, fontWeight: "500", color: wordColor }}>{word.text}</Text> : null}
        <View style={{ flex: 1 }} />
        <Btn kind="quiet" label={verb} a11y={`${verb} ${x.name}`} disabled={busy} onPress={onToggle} />
      </View>
      {meta ? <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{meta}</Text> : null}
      <QuotaMeters provider={x} now={now} />
    </Row>
  );
}

// Runtime (9.3.6): pauses, holds, deferrals, rules and overrides, with reason, author and expiry. Expired entries stay
// ten minutes, struck through, without actions.
export function Runtime({ repo, entries: serverEntries, error, a }: { repo: string; entries: RuntimeEntry[] | null; error: string | null; a: Act }) {
  const { c } = useUi();
  const release = useRpc(runtimeRelease);
  const extend = useRpc(runtimeExtend);
  const now = useNow();
  // Release hides the entry and +1 h moves its expiry at once, until the engine snapshot agrees (client/answered.ts).
  useSyncExternalStore(answered.subscribe, answered.version);
  useEffect(() => { if (serverEntries) answered.settleRuntime(repo, serverEntries, error); }, [repo, serverEntries, error]);
  if (!serverEntries) return <View style={{ gap: space[2] }}><Title text="Runtime" /><Skeleton h={88} r={radius.panel} /></View>;
  const all = answered.overlayRuntime(repo, serverEntries);
  const { holds, rest: entries } = splitHolds(all);
  const actions = (e: RuntimeEntry) => (
    <>
      {typeof e.until === "string" ? <Btn kind="quiet" label="+1 h" a11y={`Extend ${runtimeWhat(e)} by an hour`} disabled={!!a.busy} onPress={() => { const to = new Date(Date.parse(e.until as string) + 3600_000).toISOString(); const id = answered.extend(repo, e.id, to); void a.act(e.id, () => extend({ repo, id: e.id, for: to }), undefined, () => answered.drop(id)); }} /> : null}
      <Btn kind="quiet" label={runtimeAction(e)} a11y={`${runtimeAction(e)}: ${runtimeWhat(e)}`} disabled={!!a.busy}
        onPress={() => { const id = answered.release(repo, e.id); void a.act(e.id, () => release({ repo, id: e.id }), undefined, () => answered.drop(id)); }} />
    </>
  );
  return (
    <View style={{ gap: space[4] }}>
      {holds.length ? (
        <View style={{ gap: space[2] }}>
          <Title text="Holds" count={holds.length} />
          <Group>
            {holds.map((e, i) => (
              <Row key={e.id} first={i === 0} icon="Pause" title={[runtimeWhat(e), e.title].filter(Boolean).join(" · ")}
                meta={[e.reason, holdWho(e)].filter(Boolean).join(" · ")} right={actions(e)}>
                <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, color: c.foregroundMuted }}>{holdRelease(e, now)}</Text>
              </Row>
            ))}
          </Group>
        </View>
      ) : null}
      <View style={{ gap: space[2] }}>
        <Title text="Runtime" count={entries.filter((e) => !e.expired).length} />
        {error ? <InlineError text={error} /> : null}
        {!entries.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>{holds.length ? "No pauses, deferrals, rules or overrides." : "No pauses, holds, deferrals, rules or overrides."}</Text> : (
          <Group>
            {entries.map((e, i) => (
              <Row key={e.id} first={i === 0} icon={e.kind === "override" ? "SlidersHorizontal" : "Pause"} iconColor={e.kind === "override" && !e.expired ? c.statusWarning : undefined}
                title={runtimeWhat(e)} strike={e.expired} tag={e.kind}
                meta={[e.reason, e.expired ? "expired" : untilText(e.until, now), `by ${e.by}`].filter(Boolean).join(" · ")}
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
  const read = useRpc(webhookStatus);
  const q = useQuery({ queryKey: ["apm", "webhook-status"], queryFn: () => read({}), refetchInterval: 30_000 });
  useSubscription(boardChanges, {}, (e) => { if (!e.repo || e.repo.toLowerCase() === repo.toLowerCase()) void q.refetch(); });
  const now = useNow(1000);
  if (!q.data?.listening) return null;
  const rows = q.data.recent.filter((r) => r.repo.toLowerCase() === repo.toLowerCase());
  return (
    <View style={{ gap: space[2] }}>
      <Title text="Recent activity" count={rows.length} />
      {!rows.length ? <Text style={{ fontSize: type.body.fontSize, color: c.foregroundMuted }}>No deliveries yet</Text> : (
        <Group>
          {rows.map((r, i) => (
            <Row key={`${r.at}-${i}`} first={i === 0} onPress={r.target !== null ? () => open(`https://github.com/${repo}/issues/${r.target}`) : undefined} label={r.target !== null ? `Open #${r.target} on GitHub` : undefined}
              icon="Webhook" title={r.target !== null ? `${r.event} #${r.target}` : r.event}
              right={<Text style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, fontVariant: TABULAR }}>{ago(r.at, now)}</Text>} />
          ))}
        </Group>
      )}
    </View>
  );
}
