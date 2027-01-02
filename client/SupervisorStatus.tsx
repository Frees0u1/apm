import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { SupervisorCardStatus } from "../shared/panel.ts";
import { useT } from "./i18n";
import { SUPERVISOR_STATUS_TAG, supervisorNoteText, supervisorTagLabel } from "./needs-you";
import { Meta } from "./panel-kit";
import { useUi } from "./kit";
import { radius, space, type } from "./tokens";

// The autopilot supervisor status of a card: a tag with an icon and its label, bordered in its color for the two states
// that need a look. The server derives the state; this only draws it.
// This is tier 1 of the row tags (docs/design.md 2.3): the only tag with color, and the heaviest. `approved` names a
// handled PR row "Approved".
function SupervisorStatusTag({ status, approved }: { status: SupervisorCardStatus; approved?: boolean }) {
  const { c } = useUi();
  const t = useT();
  const look = SUPERVISOR_STATUS_TAG[status.state];
  const color = c[look.tone];
  const label = t(approved ? "supervisor.status.approved" : look.labelKey);
  return (
    <View accessible accessibilityLabel={approved ? `${label}. ${supervisorTagLabel(status, t)}` : supervisorTagLabel(status, t)} style={{ flexDirection: "row", alignItems: "center", gap: space[1], borderWidth: 1, borderColor: look.emphasis ? color : "transparent", borderRadius: radius.control, paddingHorizontal: space[1] }}>
      <Icon name={look.icon} size={12} color={color} />
      <Text style={{ fontSize: type.meta.fontSize, lineHeight: type.meta.lineHeight, fontWeight: "600", color }}>{label}</Text>
    </View>
  );
}

// The Row props of a card's status: the tag before the category tag, and the accent bar for Escalated and Failed.
// `approved` is set for a handled PR row (prRowApproved).
export function useSupervisorRow(status: SupervisorCardStatus | undefined, approved = false) {
  const { c } = useUi();
  if (!status) return {};
  const look = SUPERVISOR_STATUS_TAG[status.state];
  return { statusTag: <SupervisorStatusTag status={status} approved={approved} />, accentColor: look.emphasis ? c[look.tone] : undefined };
}

// The note of the status, under the card's title line. The localized note shows first. The raw text behind it (`details`,
// such as a gate error) is a second muted line.
export function SupervisorNote({ p }: { p: { status?: SupervisorCardStatus } }) {
  const t = useT();
  const note = p.status ? supervisorNoteText(p.status, t) : null;
  const details = p.status?.details;
  if (!note && !details) return null;
  return (
    <View style={{ paddingLeft: space[7] - space[1] }}>
      {note ? <Meta text={note} /> : null}
      {details ? <Meta text={details} /> : null}
    </View>
  );
}
