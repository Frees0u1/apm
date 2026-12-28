// The card that the `move` screenshot frame moves, and where. The card must sit in `from` in the fixture
// (fixtures.ts) and the board must allow the move (canMoveTo): a click on the card's current state does nothing.
// test/screenshots-move.test.mjs checks both.
export const MOVE_FRAME = { number: 43, from: "Ready", to: "Working" };
