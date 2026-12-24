// Which buttons of a held issue filing the maintainer can press. A draft the engine could not read (`error`) still
// offers File: the card shows the raw command next to the error, and the engine accepts `once` on it. Edit needs a
// readable draft that has a file to edit.
export function intakeButtonState(d: { error?: string | null; noEdit?: string | null }, busy: boolean): { file: boolean; edit: boolean; decline: boolean } {
  return { file: !busy, edit: !busy && !d.error && !d.noEdit, decline: !busy };
}
