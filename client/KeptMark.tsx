// The old-data mark (docs/board.md "Kept data"): one muted line over a view that draws the last good answer of an earlier
// read (client/kept-read.ts). It leaves when the fresh answer arrives. A failed fresh read leaves it and shows the view's own
// error with Retry.
import { Text } from "react-native";
import { useT } from "./i18n";
import { age } from "./format";
import { useUi } from "./kit";
import { space, type } from "./tokens";

// `inset`: the side padding of a full-width row. `tight`: no top padding, for a mark that sits in a row of its own controls.
export function KeptMark({ at, inset = true, tight = false }: { at: number | null; inset?: boolean; tight?: boolean }) {
  const t = useT();
  const { c, compact } = useUi();
  if (at === null) return null;
  const ago = age(new Date(at).toISOString());
  const side = compact ? space[3] : space[4];
  return (
    <Text accessibilityRole="text" accessibilityLabel={t("kept.mark.a11y", { age: ago })}
      style={{ fontSize: type.meta.fontSize, color: c.foregroundMuted, paddingTop: tight ? 0 : space[2], paddingHorizontal: inset ? side : 0 }}>
      {t("kept.mark", { age: ago })}
    </Text>
  );
}
