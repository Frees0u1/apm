// The Runs list's "Show N more" under the All filter: loads the next page of older runs.
import { View } from "react-native";
import { Btn, InlineError } from "./kit";
import { space } from "./tokens";

export function RunsMore({ count, loading, error, onPress }: { count: number; loading: boolean; error: string | null; onPress(): void }) {
  if (count <= 0) return null;
  return (
    <View style={{ gap: space[2], alignItems: "flex-start" }}>
      {error ? <InlineError text={`Couldn't load more runs: ${error}`} /> : null}
      <Btn kind="secondary" label={loading ? "Loading…" : `Show ${count} more`} a11y={`Show ${count} more runs`} disabled={loading} onPress={onPress} />
    </View>
  );
}
