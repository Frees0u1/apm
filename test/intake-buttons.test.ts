// The buttons of a held issue filing card: a draft that cannot be read still offers File.
import assert from "node:assert/strict";
import { test } from "node:test";
import { intakeButtonState } from "../client/intakeButtons.ts";

test("intakeButtonState: a readable draft allows File, Edit and Decline", () => {
  assert.deepEqual(intakeButtonState({}, false), { file: true, edit: true, decline: true });
});

test("intakeButtonState: a draft error keeps File and Decline, and turns Edit off", () => {
  assert.deepEqual(intakeButtonState({ error: "the command uses a shell expansion" }, false), { file: true, edit: false, decline: true });
});

test("intakeButtonState: a draft with no file to edit keeps File, and turns Edit off", () => {
  assert.deepEqual(intakeButtonState({ noEdit: "the command has no --file" }, false), { file: true, edit: false, decline: true });
});

test("intakeButtonState: nothing is pressable while an answer is in flight", () => {
  assert.deepEqual(intakeButtonState({}, true), { file: false, edit: false, decline: false });
});
