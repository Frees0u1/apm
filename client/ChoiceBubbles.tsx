// The choices of a decision or question card as pressable bubbles (docs/design.md 9.3.1), and the recommendation mark
// that the card shows one time: on the recommended bubble, or above the action row when the recommendation names a workflow option.
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { useT } from "./i18n";
import { Meta } from "./panel-kit";
import { Press, touchBox, useUi } from "./kit";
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

function bubbleState(selected: boolean | undefined, multiSelect: boolean) {
  if (selected === undefined) return undefined;
  return multiSelect ? { checked: selected } : { selected };
}

function MultiCheck({ checked }: { checked: boolean }) {
  const { c } = useUi();
  return (
    <View style={{
      width: 16, height: 16, borderRadius: radius.control - optical, borderWidth: 1,
      borderColor: checked ? c.accent : c.border,
      backgroundColor: checked ? c.accent : "transparent",
      alignItems: "center", justifyContent: "center",
    }}>
      {checked ? <Icon name="Check" size={12} color={c.surface0} /> : null}
    </View>
  );
}

// One pressable bubble for each choice: the heading, the recommendation mark on the marked bubble, the effect or
// description, and the pros and cons when the record has them. An old record shows its effect only.
export function ChoiceBubbles<T extends Choice>({
  choices,
  marked,
  labelOf,
  effectOf,
  a11yOf,
  titleOf,
  onPress,
  selected,
  multiSelect = false,
  disabled,
}: {
  choices: readonly T[];
  marked: Rec | null;
  labelOf: (o: T) => string;
  effectOf: (o: T) => string;
  a11yOf: (o: T) => string;
  titleOf?: (o: T) => string | undefined;
  onPress: (o: T) => void;
  selected?: (o: T) => boolean;
  multiSelect?: boolean;
  disabled?: boolean | ((o: T) => boolean);
}) {
  const { c, touch } = useUi();
  const t = useT();
  return (
    <>
      {choices.map((o) => {
        const isMarked = marked?.option === o.id;
        const isSelected = selected ? selected(o) : undefined;
        const isDisabled = typeof disabled === "function" ? disabled(o) : Boolean(disabled);
        const effect = effectOf(o);
        const title = titleOf ? titleOf(o) : (effect || undefined);
        const highlighted = Boolean(isSelected) || isMarked;
        return (
          <Press
            key={o.id}
            accessibilityRole="button"
            accessibilityLabel={a11yOf(o)}
            accessibilityState={bubbleState(isSelected, multiSelect)}
            title={title}
            disabled={isDisabled}
            onPress={() => onPress(o)}
            style={{
              gap: optical,
              padding: space[2] + optical,
              borderRadius: radius.control,
              borderWidth: 1,
              borderColor: highlighted ? c.accent : c.border,
              backgroundColor: c.surface0,
              ...(touch ? { minHeight: touchBox.minHeight } : null),
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: space[2] }}>
              {multiSelect ? <MultiCheck checked={Boolean(isSelected)} /> : null}
              <Text style={{ flex: 1, fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, fontWeight: "600", color: c.foreground }}>{labelOf(o)}</Text>
              {!multiSelect && isSelected ? <Icon name="Check" size={14} color={c.accent} /> : null}
            </View>
            {isMarked ? <RecommendedMark rec={marked} marked /> : null}
            {effect ? <Text style={{ fontSize: type.body.fontSize, lineHeight: type.body.lineHeight, color: c.foregroundMuted }}>{effect}</Text> : null}
            {o.allows ? <Meta text={allowsText(o.allows, t) ?? ""} /> : null}
            {o.pros?.map((pro) => <Meta key={pro} text={t("needsYou.decision.pro", { text: pro })} />)}
            {o.cons?.map((con) => <Meta key={con} text={t("needsYou.decision.con", { text: con })} />)}
          </Press>
        );
      })}
    </>
  );
}
