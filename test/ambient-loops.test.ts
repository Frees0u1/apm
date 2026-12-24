import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// On web, an Animated timing is an interaction by default, so a looped one holds an InteractionManager handle for good
// and `runAfterInteractions` (the next FlatList batch) never runs. Every loop under client/ must opt out.
const root = new URL("../client/", import.meta.url);

const sources = (dir: URL): URL[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(new URL(`${e.name}/`, dir)) : /\.tsx?$/.test(e.name) ? [new URL(e.name, dir)] : [],
  );

// The text of the call that opens at `open` (the index of its "("), taken by matching parentheses.
const callAt = (text: string, open: number): string => {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
};

test("every Animated.loop in client/ passes isInteraction: false", () => {
  const loops: string[] = [];
  const bad: string[] = [];
  for (const url of sources(root)) {
    const text = readFileSync(url, "utf8");
    for (const m of text.matchAll(/Animated\.loop\(/g)) {
      const line = text.slice(0, m.index).split("\n").length;
      const where = `${url.pathname.split("/client/")[1]}:${line}`;
      loops.push(where);
      if (!/isInteraction:\s*false/.test(callAt(text, m.index + m[0].length - 1))) bad.push(where);
    }
  }
  assert.ok(loops.length > 0, "found no Animated.loop in client/");
  assert.deepEqual(bad, [], "Animated.loop without isInteraction: false");
});
