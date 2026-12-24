// The New request surfaces reducer (client/request-surfaces.ts): every transition Requests.tsx dispatches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { noSurfaces, surfacesReducer, type Surfaces, type SurfacesAction } from "../client/request-surfaces.ts";

const run = (s: Surfaces, ...actions: SurfacesAction[]) => actions.reduce(surfacesReducer, s);

test("compose opens the form with its repository, closes the list and the preview, and counts each open", () => {
  const s = run(noSurfaces, { type: "openList" }, { type: "openPreview", id: "q1" }, { type: "openList" }, { type: "compose", repo: "acme/a" });
  assert.deepEqual(s, { sheet: { open: true, repo: "acme/a", opened: 1 }, listOpen: false, previewId: null });
  // Edit on a failed request while the form is open reloads the draft: `opened` counts again.
  assert.deepEqual(run(s, { type: "compose", repo: null }).sheet, { open: true, repo: null, opened: 2 });
});

test("sheetRepo changes the repository; closeSheet and sent close the form and keep its repository and count", () => {
  const s = run(noSurfaces, { type: "compose", repo: "acme/a" }, { type: "sheetRepo", repo: "acme/b" });
  assert.deepEqual(s.sheet, { open: true, repo: "acme/b", opened: 1 });
  assert.deepEqual(run(s, { type: "closeSheet" }).sheet, { open: false, repo: "acme/b", opened: 1 });
  assert.deepEqual(run(s, { type: "sent" }).sheet, { open: false, repo: "acme/b", opened: 1 });
});

test("openList and closeList; openPreview closes the list; closePreview closes the preview", () => {
  const list = run(noSurfaces, { type: "openList" });
  assert.equal(list.listOpen, true);
  assert.equal(run(list, { type: "closeList" }).listOpen, false);
  const preview = run(list, { type: "openPreview", id: "q1" });
  assert.equal(preview.listOpen, false);
  assert.equal(preview.previewId, "q1");
  assert.equal(run(preview, { type: "closePreview" }).previewId, null);
});

test("previewDone and discarded close the preview only while it shows that request", () => {
  const s = run(noSurfaces, { type: "openPreview", id: "q2" });
  for (const type of ["previewDone", "discarded"] as const) {
    assert.equal(surfacesReducer(s, { type, id: "q2" }).previewId, null, type);
    assert.equal(surfacesReducer(s, { type, id: "q1" }), s, `${type} of another request changes nothing`);
  }
});

test("leaveForAgent closes the list and the preview and keeps the form", () => {
  const s = run(noSurfaces, { type: "compose", repo: "acme/a" }, { type: "openList" }, { type: "openPreview", id: "q1" });
  const left = run(s, { type: "openList" }, { type: "leaveForAgent" });
  assert.equal(left.listOpen, false);
  assert.equal(left.previewId, null);
  assert.deepEqual(left.sheet, s.sheet);
});

test("Requests reads the open surfaces through one useLatest, not refs synced in layout effects", () => {
  const src = readFileSync(new URL("../client/Requests.tsx", import.meta.url), "utf8");
  assert.match(src, /const shownRef = useLatest\(surfaces\);/);
  assert.doesNotMatch(src, /sheetOpen\.current|listOpenRef|previewIdRef/);
  assert.doesNotMatch(src, /useLayoutEffect\(/);
});
