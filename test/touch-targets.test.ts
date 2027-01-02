import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (file: string) => readFileSync(new URL(`../client/${file}.tsx`, import.meta.url), "utf8");
const kit = source("kit");
const follow = source("FollowUps");

test("Phone controls use a real 44 by 44 layout box", () => {
  assert.match(kit, /touchBox = \{ minWidth: 44, minHeight: 44/);
  for (const [file, control] of [
    [kit, "MoreLink"], [kit, "Switch"], [source("NeedsYou"), "FilterRow"],
    [follow, "ItemRow"], [follow, "RefLink"], [follow, "HistoryList"],
  ]) {
    const body = file.split(`function ${control}(`)[1].split("\n}\n")[0];
    const targets = body.match(/touch \? (?:\{ \.\.\.)?touchBox\b(?!\.)/g);
    assert.equal(targets?.length, control === "ItemRow" ? 2 : 1, control);
    if (control === "FilterRow") {
      assert.match(body, /gap: space\[2\]/);
      assert.match(body, /hitSlop=\{touch \? undefined : space\[1\]\}/);
    }
    if (control === "HistoryList") {
      assert.match(body, /<Skeleton h=\{touch \? touchBox.minHeight : 36\}/);
    }
  }
  assert.match(source("ChoiceBubbles"), /touch \? \{ minHeight: touchBox\.minHeight \} : null/);
  assert.match(kit, /minHeight: touch \|\| p.full \? 44/);
  assert.match(kit, /touch && !p.shrink \? \{ minWidth: 44 \}/);
  assert.match(kit, /width: 36, height: 20/);
  assert.match(kit, /width: 16, height: 16/);
});
