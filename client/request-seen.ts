// Which requests of the feed this device started, and the last status it saw of each, so the board toasts only the
// transitions of its own requests (client/Requests.tsx). Pure and node-importable (no react-native), so
// test/request-seen.test.ts runs it.
//
// Both collections follow the feed: an id that left the rows (cleared, or aged out of the server's list) is forgotten,
// unless its request is in flight (`drafting` or `filing`) and the server has not listed it yet.
type Status = string;
type Transition = "preview" | "filed" | "failed";

const inFlight = (s: Status | undefined) => s === "drafting" || s === "filing";
const isTransition = (s: Status): s is Transition => s === "preview" || s === "filed" || s === "failed";

export function createRequestSeen() {
  const mine = new Set<string>();
  const seen = new Map<string, Status>();
  return {
    // A feed event: the transitions of our own requests, then the forgotten ids.
    observe(rows: readonly { id: string; status: Status }[]): { id: string; to: Transition }[] {
      const out: { id: string; to: Transition }[] = [];
      for (const row of rows) {
        const before = seen.get(row.id);
        const ours = inFlight(before) || (mine.has(row.id) && before !== row.status);
        if (ours && before !== row.status && isTransition(row.status)) out.push({ id: row.id, to: row.status });
        seen.set(row.id, row.status);
      }
      const live = new Set(rows.map((r) => r.id));
      for (const id of [...seen.keys()]) if (!live.has(id) && !inFlight(seen.get(id))) seen.delete(id);
      for (const id of mine) if (!live.has(id) && !inFlight(seen.get(id))) mine.delete(id);
      return out;
    },
    // We start a request or a step of it (Send, Confirm & file, Revise, Retry). The returned function puts the old state back
    // when the call is refused, so the next feed event is not mistaken for a new transition and nothing stays in flight.
    begin(id: string, status: "drafting" | "filing"): () => void {
      const wasMine = mine.has(id);
      const before = seen.get(id);
      mine.add(id);
      seen.set(id, status);
      return () => {
        // The feed has reported a newer status since: that one stands, and the id stays ours.
        if (seen.get(id) !== status) return;
        if (!wasMine) mine.delete(id);
        if (before === undefined) seen.delete(id);
        else seen.set(id, before);
      };
    },
    size: () => ({ mine: mine.size, seen: seen.size }),
  };
}
