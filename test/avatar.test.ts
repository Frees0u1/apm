import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import { runAvatarState, type RunRow } from "../shared/panel.ts";

const run = (state: string, routed = false) => ({ state, routed }) as unknown as RunRow;
const dir = new URL("../client/", import.meta.url);
const sources = readdirSync(dir).filter((n) => /\.tsx?$/.test(n)).map((f) => [f, readFileSync(new URL(f, dir), "utf8")] as const);
const read = (f: string) => sources.find(([n]) => n === f)![1];
const bodyOf = (src: string, fn: string) => {
  const start = src.indexOf(`function ${fn}`);
  assert.ok(start >= 0, `${fn} exists`);
  return src.slice(start, src.indexOf("\n}\n", start));
};

test("a run's avatar ring follows its state", () => {
  assert.equal(runAvatarState(run("running")), "running");
  for (const s of ["lost", "no_report", "failed"]) assert.equal(runAvatarState(run(s)), "attention", s);
  assert.equal(runAvatarState(run("waiting")), "attention");
  for (const s of ["lost", "no_report", "failed"]) assert.equal(runAvatarState(run(s, true)), "idle", `${s} routed`);
  for (const s of ["queued", "starting", "suspended", "ended", "reported", "published", "done", "cancelled"]) assert.equal(runAvatarState(run(s)), "idle", s);
});

test("every agent avatar is the shared robot: no client file draws one through Face, SHAPES, RunningRing or a vendor mark", () => {
  for (const [f, src] of sources) {
    assert.doesNotMatch(src, /\bFace\b|\bSHAPES\b|\bRunningRing\b|\bringColor\b/, `${f} keeps an old avatar part`);
  }
  // The vendor mark stays only for provider rows: its definition in Agents.tsx and its two users. The robot is the one
  // avatar drawer of the mark: it renders the one-color bulb mark and the small provider badge.
  const marks = sources.filter(([, src]) => /<VendorMark\b/.test(src)).map(([f]) => f).sort();
  assert.deepEqual(marks, ["ProvidersPanel.tsx", "panel-kit.tsx"]);
  assert.doesNotMatch(bodyOf(read("Agents.tsx"), "ProviderAvatar"), /VendorMark|vendorIcon|vendorMark/, "ProviderAvatar draws no vendor mark");
  assert.match(bodyOf(read("Agents.tsx"), "ProviderAvatar"), /<Robot\b/, "ProviderAvatar renders the shared Robot");
  assert.match(bodyOf(read("Agents.tsx"), "ProviderAvatar"), /width: size, height: size/, "ProviderAvatar keeps a size x size box");
  const robot = read("Robot.tsx");
  assert.match(robot, /vendorMark\(provider as Vendor/, "the robot draws the bulb mark");
  assert.match(robot, /vendorIcon\(provider as Vendor, false\)/, "the robot draws the small provider badge");
});

test("the design and board docs name no removed avatar part", () => {
  for (const doc of ["../docs/design.md", "../docs/board.md"]) {
    const text = readFileSync(new URL(doc, import.meta.url), "utf8");
    assert.doesNotMatch(text, /RunningRing|ringColor|\bSHAPES\b|breathing ring|smile arc|View`-drawn provider avatars/, `${doc} names a removed avatar part`);
  }
});

test("only the robot draws an avatar's state ring; only the +N chip uses AttentionRing; RunAvatar draws no border of its own", () => {
  for (const [f, src] of sources.filter(([n]) => n !== "Agents.tsx")) {
    assert.doesNotMatch(src, /<AttentionRing/, `${f} uses the chip's ring directly`);
  }
  const agents = read("Agents.tsx");
  assert.equal(agents.match(/<AttentionRing\b/g)?.length, 1, "AttentionRing has one use");
  assert.match(bodyOf(agents, "AgentRow"), /<AttentionRing radius=\{size \/ 2\} \/>/, "the one use is the +N chip");
  const body = bodyOf(read("run-ui.tsx"), "RunAvatar");
  assert.ok(body.includes("<ProviderAvatar"), "RunAvatar renders the shared avatar");
  assert.doesNotMatch(body, /border|badge/, "RunAvatar has no border and no badge");
});
