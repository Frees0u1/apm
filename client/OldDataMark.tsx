import type { FeedGateState } from "../shared/cards";
import { FeedGate } from "./FeedGate";
import { savedText } from "./feed-gate";
import { useT } from "./i18n";
import { Meta } from "./panel-kit";
import { useNow } from "./useNow";

export function OldDataMark({ gate, what }: { gate?: FeedGateState | null; what: string }) {
  const t = useT();
  const now = useNow(gate?.stale ? 30_000 : null);
  if (!gate?.stale || gate.keptAt == null) return null;
  return <>
    <Meta text={savedText(t, gate.keptAt, now)} />
    <FeedGate gate={gate} what={what} />
  </>;
}
