// Retires the supervisor's held cards whose worker request is settled (spec/supervisor.md, Retired cards).
import { ignore } from "../../../shared/ignore.mjs";
import { answerLineTarget, targetPending } from "../supervisor-gates.mjs";
import { editSession, readSession } from "../supervisor-session.mjs";
import { engineState } from "./state/index.mjs";
import { permissionKey } from "./signals.mjs";

// A card for the supervisor's own `supervisor answer <run> <request>` line is moot once that worker request is answered,
// withdrawn or gone. An unreadable target keeps its card until the state can be read.
function staleAnswerCard(engine, card) {
  const target = card.command ? answerLineTarget(card.command) : null;
  if (!target) return false;
  try {
    return !targetPending(engine.dir, target.run, target.request);
  } catch (error) {
    ignore("an unreadable target keeps its card", error);
    return false;
  }
}

// A card that no answer may settle: missing, answered, retired, or moot now.
export const cardClosed = (engine, card) => !card || Boolean(card.answer) || Boolean(card.retired) || staleAnswerCard(engine, card);

// Retires every unanswered card whose answer line names a settled target (also one left from before a restart): it
// gets `retired` and no `expires`, so no answer or replay can grant it. The history stays: each card keeps its record and
// one `permission.retired` event is appended. Returns the retired request ids.
export function retireStaleCards(engine) {
  const retired = [];
  const now = engine.now();
  // Most ticks have no such card: skip the session lock then.
  const open = Object.values(readSession(engine.dir)?.asyncCards ?? {}).some((card) => !card.answer && !card.retired && answerLineTarget(card.command));
  if (!open) return retired;
  editSession(engine.dir, (cur) => {
    const cards = cur?.asyncCards;
    if (!cards) return;
    const next = { ...cards };
    for (const [id, card] of Object.entries(cards)) {
      if (card.answer || card.retired || !staleAnswerCard(engine, card)) continue;
      next[id] = { ...card, retired: "target-settled", expires: null };
      retired.push(id);
    }
    if (retired.length) return { ...cur, asyncCards: next };
  }, now, 20);
  const st = engineState(engine);
  for (const id of retired) {
    const card = readSession(engine.dir)?.asyncCards?.[id];
    st.events.append({ kind: "permission.retired", run: null, role: "supervisor", agentId: card?.agentId ?? null, request: id, subject: card?.command ?? null, held: card?.ask?.held ?? null, async: true }, now);
    const key = permissionKey("supervisor", id);
    st.lock("signals", () => st.signals.remove([key], (s) => s.key === key));
  }
  return retired;
}
