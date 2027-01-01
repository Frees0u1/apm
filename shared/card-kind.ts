// The card kind of `apm.card.discuss`, told apart from one Needs you item. The client and the server both use it, so the
// pair `{kind, key: item.key}` that a card sends is the pair the server accepts.
import type { CardDiscussKind } from "./contracts.ts";
import type { ForYouItem } from "./panel.ts";

export function cardKindOf(item: ForYouItem): CardDiscussKind {
  if (item.kind === "permission") {
    const { ask } = item;
    if (ask.held === "intake-file") return "intake";
    return ask.kind === "question" || ask.rule === "question" || ask.question ? "question" : "permission";
  }
  if (item.kind === "decision") return item.decision.kind === "follow-up-missing" ? "followUpMissing" : "decision";
  if (item.kind === "followUp") return "followUpReport";
  return item.kind;
}
