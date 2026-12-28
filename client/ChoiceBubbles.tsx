// The worker choices of a decision card as lettered bubbles (docs/design.md 9.3.1), and the recommendation mark that the
// card shows one time: on the recommended bubble, or above the letter row when the recommendation names Reply other.
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { useT } from "./i18n";
import { Meta } from "./panel-kit";
import { useUi } from "./kit";
import { allowsText, recAttribution, type Rec } from "./recommendation";
import { optical, radius, space, type } from "./tokens";

// The recommendation mark of one decision option: the attribution and the reason, shown one time under the marked
// option (or above the letter row with the option named). It renders nothing for any other option, and never for the close option.
export function RecommendedMark({ rec, marked, option }: { rec: Rec; marked: boolean; option?: string }) {
  const { c } = useUi();
  const t = useT();
  if (!marked) return null;
  const attr = recAttribution(rec.by, t);
  const heading = option ? `${attr}${rec.by ? " " : ": "}${option}` : attr;
  return (
    <View accessible accessibilityLabel={`${heading}${rec.why ? `: ${rec.why}` : ""}`}
      style={{ flexDirection: "row", gap: space[1], alignItems: "flex-start" }}>
      <Icon name="Sparkles" size={14} color={c.accent} />
      <View style={{ flex: 1, gap: optical }}>
        <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color: c.foregroundMuted }}>{heading}</Text>
        {rec.why ? <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foreground }}>{rec.why}</Text> : null}
      </View>
    </View>
  );
}

type Choice = { id: string; pros?: string[]; cons?: string[]; allows?: { pattern: string; run: string } };

// One bubble for each choice: the letter and label, the recommendation mark on the marked bubble, the effect, and the pros
// and cons when the record has them. An old record shows its effect only. `labelOf` gives the heading ("A. label").
export function ChoiceBubbles<T extends Choice>({ choices, marked, labelOf, effectOf }: { choices: readonly T[]; marked: Rec | null; labelOf: (o: T) => string; effectOf: (o: T) => string }) {
  const { c } = useUi();
  const t = useT();
  return (
    <>
      {choices.map((o) => (
        <View key={o.id} style={{ gap: optical, padding: space[2] + optical, borderRadius: radius.control, borderWidth: 1, borderColor: marked?.option === o.id ? c.accent : c.border, backgroundColor: c.surface0 }}>
          <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: c.foreground }}>{labelOf(o)}</Text>
          {marked?.option === o.id ? <RecommendedMark rec={marked} marked /> : null}
          <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{effectOf(o)}</Text>
          {o.allows ? <Meta text={allowsText(o.allows, t) ?? ""} /> : null}
          {o.pros?.map((pro) => <Meta key={pro} text={t("needsYou.decision.pro", { text: pro })} />)}
          {o.cons?.map((con) => <Meta key={con} text={t("needsYou.decision.con", { text: con })} />)}
        </View>
      ))}
    </>
  );
}
