// The scroll of a Settings shortcut (client/scroll-focus.ts): it waits for the first real layout of its part.
import assert from "node:assert/strict";
import test from "node:test";
import { ScrollFocus } from "../client/scroll-focus.ts";

const scrollView = () => { const calls: number[] = []; return { calls, node: { scrollTo: (o: { y: number }) => { calls.push(o.y); } } }; };

test("A cold read: the scroll waits for the layout of its part, and a hidden layout does not count", () => {
  const { calls, node } = scrollView();
  const scroll = new ScrollFocus<"profile" | "capacity">();
  scroll.attach(node);
  scroll.want("capacity");
  assert.deepEqual(calls, []);
  scroll.laid("profile", 40, 100);
  scroll.laid("capacity", 0, 0);
  assert.deepEqual(calls, []);
  scroll.laid("capacity", 300, 120);
  assert.deepEqual(calls, [300]);
  // The request is done: a later layout moves nothing.
  scroll.laid("capacity", 340, 120);
  assert.deepEqual(calls, [300]);
});

test("A known offset scrolls at once, again for each ask; a scroll view that mounts later takes the waiting ask", () => {
  const { calls, node } = scrollView();
  const scroll = new ScrollFocus<"profile" | "capacity">();
  scroll.laid("profile", 80, 100);
  scroll.want("profile");
  assert.deepEqual(calls, []);
  scroll.attach(node);
  assert.deepEqual(calls, [80]);
  scroll.want("profile");
  assert.deepEqual(calls, [80, 80]);
});
