// The open surfaces of New request (client/Requests.tsx): the form sheet, the Requests list and the Preview sheet.
// Opening one closes the others, so one reducer holds them. Each action is one thing the user (or the feed) did.
// Pure: no React here, so node tests it.

export type Surfaces = {
  // `opened` counts compose actions, so the form reloads the draft even when it is already open (Edit on a failed request).
  sheet: { open: boolean; repo: string | null; opened: number };
  listOpen: boolean;
  // The request whose Preview sheet is open.
  previewId: string | null;
};

export type SurfacesAction =
  // The form opens with the repository given; it closes the list and the preview.
  | { type: "compose"; repo: string | null }
  | { type: "sheetRepo"; repo: string }
  | { type: "closeSheet" }
  // A Send closes the form at once; the server drafts the request.
  | { type: "sent" }
  | { type: "openList" }
  | { type: "closeList" }
  | { type: "openPreview"; id: string }
  | { type: "closePreview" }
  // Confirm & file finished or the request was discarded: the preview closes only when it still shows that request.
  | { type: "previewDone"; id: string }
  | { type: "discarded"; id: string }
  // The user went to the drafting agent: the list and the preview close.
  | { type: "leaveForAgent" };

export const noSurfaces: Surfaces = { sheet: { open: false, repo: null, opened: 0 }, listOpen: false, previewId: null };

export function surfacesReducer(s: Surfaces, a: SurfacesAction): Surfaces {
  switch (a.type) {
    case "compose":
      return { listOpen: false, previewId: null, sheet: { open: true, repo: a.repo, opened: s.sheet.opened + 1 } };
    case "sheetRepo":
      return { ...s, sheet: { ...s.sheet, repo: a.repo } };
    case "closeSheet":
    case "sent":
      return { ...s, sheet: { ...s.sheet, open: false } };
    case "openList":
      return { ...s, listOpen: true };
    case "closeList":
      return { ...s, listOpen: false };
    case "openPreview":
      return { ...s, listOpen: false, previewId: a.id };
    case "closePreview":
      return { ...s, previewId: null };
    case "previewDone":
    case "discarded":
      return s.previewId === a.id ? { ...s, previewId: null } : s;
    case "leaveForAgent":
      return { ...s, listOpen: false, previewId: null };
  }
}
