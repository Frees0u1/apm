// The `move` screenshot frame must move a card to a state the board allows, never to the card's current state.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { canMoveTo, DEFAULT_STATES } from "../shared/contracts.ts";
import { MOVE_FRAME } from "../scripts/screenshots/move-frame.mjs";

const fixtures = fs.readFileSync(new URL("../scripts/screenshots/fixtures.ts", import.meta.url), "utf8");

test("the move frame's card is in its source state in the fixture", () => {
  const m = fixtures.match(new RegExp(`\\bissue\\(${MOVE_FRAME.number}, "[^"]*", "(\\w+)"`));
  assert.ok(m, `fixtures.ts has no issue(${MOVE_FRAME.number}, ...)`);
  assert.equal(m[1], MOVE_FRAME.from);
});

test("the move frame moves to another state that the board allows", () => {
  assert.notEqual(MOVE_FRAME.from, MOVE_FRAME.to);
  assert.equal(canMoveTo(MOVE_FRAME.from, MOVE_FRAME.to, DEFAULT_STATES), true);
});
