import assert from "node:assert/strict";
import { test } from "node:test";
import { lift, radius, space, type } from "../client/tokens.ts";

// docs/design.md "Design direction" and 1.2.
test("tokens: spacing is a 4-point scale", () => {
  assert.deepEqual(Object.values(space), [4, 8, 12, 16, 20, 24, 32]);
});

test("tokens: four radii and the compact sheet top", () => {
  assert.deepEqual({ ...radius }, { control: 6, card: 8, panel: 12, pill: 999, sheetTop: 16 });
});

test("tokens: seven type roles, size/line height and weight", () => {
  const row = (r: keyof typeof type) => `${type[r].fontSize}/${type[r].lineHeight} ${type[r].fontWeight}`;
  assert.deepEqual(Object.keys(type), ["display", "heading", "section", "title", "body", "meta", "caption"]);
  assert.deepEqual(
    (Object.keys(type) as (keyof typeof type)[]).map(row),
    ["28/32 600", "20/26 600", "15/20 600", "14/20 500", "13/18 400", "12/16 400", "11/14 500"],
  );
});

test("tokens: the lift shadow follows surface0", () => {
  const light = lift("#ffffff");
  const dark = lift("#181B1A");
  assert.notDeepEqual(light, dark);
  assert.ok(dark.shadowOpacity! > light.shadowOpacity!);
  assert.deepEqual(lift("#fafafa"), light);
  assert.ok(light.elevation && dark.elevation);
});
