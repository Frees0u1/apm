import assert from "node:assert/strict";
import { test } from "node:test";
import { boardSettingsDirty, draftingChoice, isAutomatic, settingsSchema, type BoardDraft } from "../shared/contracts.ts";
import { menuPlacement } from "../client/tokens.ts";

const saved: BoardDraft = settingsSchema.parse({ repos: ["a/b"], ghUser: "me", statsCheckouts: { "a/b": "/x" } });
const draft = (patch: Partial<BoardDraft>): BoardDraft => ({ ...saved, ...patch });

test("boardSettingsDirty: false for an untouched form", () => {
  assert.equal(boardSettingsDirty(saved, draft({})), false);
});

test("boardSettingsDirty: true when any field differs", () => {
  const patches: Partial<BoardDraft>[] = [
    { repos: ["a/b", "c/d"] }, { ghUser: "you" }, { ghPath: "/usr/bin/gh" },
    { requests: { provider: "claude", model: "" } }, { requests: { provider: "", model: "m" } },
    { statsCheckouts: { "a/b": "/y" } }, { webhook: { ...saved.webhook, enabled: true } }, { webhook: { ...saved.webhook, notify: true } },
    { sidebar: "rich" },
  ];
  for (const p of patches) assert.equal(boardSettingsDirty(saved, draft(p)), true, JSON.stringify(p));
});

test("settings: sidebar defaults to lite, also for stored settings without the key (#868)", () => {
  assert.equal(settingsSchema.parse({}).sidebar, "lite");
  assert.equal(settingsSchema.parse({ repos: ["a/b"], ghUser: "me" }).sidebar, "lite");
  assert.equal(settingsSchema.parse({ sidebar: "rich" }).sidebar, "rich");
  assert.equal(settingsSchema.safeParse({ sidebar: "huge" }).success, false);
});

test("boardSettingsDirty: checkout paths compare as Save stores them", () => {
  assert.equal(boardSettingsDirty(saved, draft({ statsCheckouts: { "a/b": " /x ", "c/d": "  " } })), false);
  assert.equal(boardSettingsDirty(saved, draft({ statsCheckouts: {} })), true);
});

test("boardSettingsDirty: the stored (normalized) values of a save are clean, so Save reads Saved", () => {
  const typed = { ...saved, webhook: { ...saved.webhook, path: " /hook " }, statsCheckouts: { "a/b": "/x", "gone/repo": "/z" } };
  assert.equal(boardSettingsDirty(saved, typed), true);
  const stored = settingsSchema.parse({ ...saved, webhook: typed.webhook, statsCheckouts: { "a/b": "/x" } });
  assert.equal(boardSettingsDirty(stored, stored), false);
});

const win = { width: 800, height: 600 };
const menu = { width: 200, height: 120 };

test("menuPlacement: opens below the trigger, right edges aligned", () => {
  assert.deepEqual(menuPlacement({ x: 500, y: 100, width: 32, height: 32 }, menu, win), { left: 332, top: 136, from: "top" });
});

test("menuPlacement: flips above near the bottom", () => {
  assert.deepEqual(menuPlacement({ x: 500, y: 540, width: 32, height: 32 }, menu, win), { left: 332, top: 416, from: "bottom" });
});

test("menuPlacement: clamps inside the window", () => {
  const p = menuPlacement({ x: 0, y: 100, width: 32, height: 32 }, menu, win);
  assert.equal(p.left, 8);
  const q = menuPlacement({ x: 790, y: 100, width: 32, height: 32 }, menu, win);
  assert.equal(q.left, 592);
});

test("draftingChoice: Automatic stores an empty provider and model; a model never pins a provider (#933)", () => {
  const pinned = { provider: "claude", model: "opus" };
  assert.deepEqual(draftingChoice(pinned, { kind: "automatic" }), { provider: "", model: "" });
  assert.equal(isAutomatic(draftingChoice(pinned, { kind: "automatic" })), true);
  assert.deepEqual(draftingChoice(pinned, { kind: "provider", provider: "codex" }), { provider: "codex", model: "" });
  assert.deepEqual(draftingChoice(pinned, { kind: "model", model: "sonnet" }), { provider: "claude", model: "sonnet" });
  const auto = { provider: "", model: "" };
  assert.deepEqual(draftingChoice(auto, { kind: "model", model: "sonnet" }), auto);
  assert.deepEqual(draftingChoice(auto, { kind: "model", model: "" }), auto);
  assert.equal(settingsSchema.parse({ requests: draftingChoice(pinned, { kind: "automatic" }) }).requests.provider, "");
});

test("menuPlacement: stays below when neither side fits", () => {
  const p = menuPlacement({ x: 100, y: 20, width: 32, height: 32 }, { width: 200, height: 580 }, { width: 800, height: 600 });
  assert.equal(p.from, "top");
  assert.equal(p.top, 12);
});
