// Start discussion on a Needs you card (docs/design.md 9.3.1): one quiet button with one robot icon, the same on every card
// kind. A press opens a temporary discussion session through `apm.card.discuss` and opens its agent. The card stays in Needs
// you. A failure shows on the card (`CardDiscussError`) and the card stays open.
import { useT } from "./i18n";
import { Btn, InlineError } from "./kit";
import type { CardEnv } from "./NeedsYou";

// The one robot glyph of every discussion button. It differs from the supervisor robot (client/Robot.tsx) and from the `Bot`
// icon of the agents line and the Engine panel, so a press reads as "talk about this card", not as a worker.
const DISCUSS_ICON = "BotMessageSquare";

// `subject` names the card in the accessible label. `start` replaces the call for the decision card, which keeps `apm.decision.discuss`.
export function CardDiscussButton({ p, subject, start }: { p: CardEnv; subject: string; start?: () => Promise<{ agentId: string }> }) {
  const t = useT();
  const { openAgent, cardKey } = p;
  if (!openAgent) return null;
  return (
    <Btn
      kind="quiet"
      icon={DISCUSS_ICON}
      label={t("needsYou.decision.startDiscussion")}
      a11y={t("needsYou.discuss.startFor", { subject })}
      disabled={p.locked || !!p.busy}
      onPress={() => {
        if (p.locked) return;
        p.clearDiscussError(cardKey);
        void p.a.act(`${cardKey}:discuss`, async () => {
          const res = await (start ? start() : p.discussCard({ repo: p.repo, kind: p.kind, key: p.itemKey }));
          p.clearDiscussError(cardKey);
          openAgent(res.agentId);
          return {};
        }, t("needsYou.decision.discussionOpened"), (m) => p.setDiscussErrors((prev) => ({ ...prev, [cardKey]: m })));
      }}
    />
  );
}

// The inline error of a failed press, under the card's own answer error.
export function CardDiscussError({ p }: { p: CardEnv }) {
  const t = useT();
  const error = p.discussErrors[p.cardKey];
  return error ? <InlineError text={t("needsYou.decision.discussFailed", { error })} /> : null;
}
