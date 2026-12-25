// The Runs list's "Show N more" under the All filter: loads the next page of older runs.
import { View } from "react-native";
import { RUNS_PAGE } from "../shared/contracts";
import { useT } from "./i18n";
import { Btn, InlineError } from "./kit";
import { space } from "./tokens";

export function RunsMore({ count, loading, error, onPress }: { count: number; loading: boolean; error: string | null; onPress(): void }) {
  const t = useT();
  if (count <= 0) return null;
  const next = Math.min(count, RUNS_PAGE);
  return (
    <View style={{ gap: space[2], alignItems: "flex-start" }}>
      {error ? <InlineError text={t("runs.more.loadFailed", { error })} /> : null}
      <Btn kind="secondary" label={loading ? t("common.loading") : t("runs.more.show", { next })} a11y={t("runs.more.showA11y", { next, count })} disabled={loading} onPress={onPress} />
    </View>
  );
}
