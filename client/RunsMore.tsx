// The Runs list's "Show N more" under the All filter: loads the next page of older runs.
import { View } from "react-native";
import { RUNS_PAGE } from "../shared/contracts";
import { Btn, InlineError } from "./kit";
import { space } from "./tokens";

export function RunsMore({ count, loading, error, onPress }: { count: number; loading: boolean; error: string | null; onPress(): void }) {
  if (count <= 0) return null;
  const next = Math.min(count, RUNS_PAGE);
  return (
    <View style={{ gap: space[2], alignItems: "flex-start" }}>
      {error ? <InlineError text={`Couldn't load more runs: ${error}`} /> : null}
      <Btn kind="secondary" label={loading ? "Loading…" : `Show ${next} more`} a11y={`Show ${next} more runs, ${count} older in all`} disabled={loading} onPress={onPress} />
    </View>
  );
}
