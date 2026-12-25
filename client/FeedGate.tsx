// The one loading form of a view that waits on a board subscription (client/feed-gate.ts, docs/board.md Loading): the
// view's own skeleton while the first event is on its way, an inline error with Retry once the feed failed or stalled.
import type { ReactNode } from "react";
import { View } from "react-native";
import type { FeedGateState } from "../shared/contracts";
import { useT } from "./i18n";
import { Btn, InlineError } from "./kit";
import { space } from "./tokens";

// An inline error and its Retry button. `what` names the feed in the button's accessible name ("Retry <what>").
export function FeedRetry({ text, what, onRetry }: { text: string; what: string; onRetry(): void }) {
  const t = useT();
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] }}>
      <View style={{ flexShrink: 1 }}><InlineError text={text} /></View>
      <Btn kind="secondary" label={t("common.retry")} a11y={t("common.retryWhat", { what })} onPress={onRetry} />
    </View>
  );
}

// The skeleton (or nothing) until the gate fails, then the error with Retry. A view renders its data itself; this
// stands where its skeleton stood.
export function FeedGate({ gate, what, skeleton = null }: { gate: FeedGateState | null | undefined; what: string; skeleton?: ReactNode }) {
  const t = useT();
  if (gate?.state !== "failed") return <>{skeleton}</>;
  return <FeedRetry text={t("common.loadFailed", { what, error: gate.error ?? "" })} what={what} onRetry={gate.retry} />;
}
