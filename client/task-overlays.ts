// The Tasks board's overlays and drag (client/TaskBoard.tsx). The overlays (Move sheet, Blocked sheet, Block dialog, Close
// dialog, Already running dialog) close together on the preview; the drag and the hovered cell end together. Each action is
// one thing the user did. Pure: no React here, so node tests it.
import type { AlreadyRunningTarget } from "./startWorkFlow.ts";

export type Overlays = {
  // The key of the issue whose Move sheet is open.
  pickingKey: string | null;
  // The key of the blocked issue whose sheet is open.
  detail: string | null;
  // The issue the Block dialog asks a reason for.
  blocking: { repo: string; number: number; from: string | null } | null;
  closing: { repo: string; issue: number } | null;
  alreadyRunning: AlreadyRunningTarget | null;
};
export type Overlay = keyof Overlays;

export type OverlaysAction =
  | { type: "openMove"; key: string }
  | { type: "openBlocked"; key: string }
  | { type: "askBlock"; target: NonNullable<Overlays["blocking"]> }
  | { type: "askClose"; target: NonNullable<Overlays["closing"]> }
  | { type: "showAlreadyRunning"; target: AlreadyRunningTarget }
  | { type: "close"; which: Overlay }
  | { type: "issueGone" }
  | { type: "closeForPreview" };

export const noOverlays: Overlays = { pickingKey: null, detail: null, blocking: null, closing: null, alreadyRunning: null };

// On the preview (a failed read) no sheet that offers an action stays open. Each holds null while closed.
export const mustCloseSheets = (readOnly: boolean, o: Overlays) => readOnly && (o.pickingKey !== null || o.detail !== null || o.blocking !== null);

// The board dispatches `issueGone` and `closeForPreview` while it renders. Each returns the same state when nothing it
// closes is open, so a stray dispatch changes nothing.
export function overlaysReducer(s: Overlays, a: OverlaysAction): Overlays {
  switch (a.type) {
    case "openMove":
      return { ...s, pickingKey: a.key };
    case "openBlocked":
      return { ...s, detail: a.key };
    case "askBlock":
      return { ...s, blocking: a.target };
    case "askClose":
      return { ...s, closing: a.target };
    case "showAlreadyRunning":
      return { ...s, alreadyRunning: a.target };
    case "close":
      return s[a.which] === null ? s : { ...s, [a.which]: null };
    // An issue gone from a refresh closes its Move sheet for good, so it does not reopen when the issue comes back.
    case "issueGone":
      return s.pickingKey === null ? s : { ...s, pickingKey: null };
    case "closeForPreview":
      return s.pickingKey === null && s.detail === null && s.blocking === null ? s : { ...s, pickingKey: null, detail: null, blocking: null };
  }
}

// A card moves only inside its own repository's lane, so the drag and the hovered cell carry the repository.
export type Drag = {
  drag: { key: string; repo: string; from: string | null; states: string[] } | null;
  hover: string | null; // `${repo}\0${state}`
};

export type DragAction =
  | { type: "dragStart"; drag: NonNullable<Drag["drag"]> }
  | { type: "hover"; cell: string; on: boolean }
  // The drag ended: dropped, cancelled, or a move began some other way.
  | { type: "dragEnd" };

export const noDrag: Drag = { drag: null, hover: null };

export function dragReducer(s: Drag, a: DragAction): Drag {
  switch (a.type) {
    case "dragStart":
      return { ...s, drag: a.drag };
    // Leaving a cell clears the hover only when that cell holds it: the next cell may already have entered.
    case "hover": {
      if (a.on) return s.hover === a.cell ? s : { ...s, hover: a.cell };
      return s.hover === a.cell ? { ...s, hover: null } : s;
    }
    case "dragEnd":
      return s.drag === null && s.hover === null ? s : noDrag;
  }
}
