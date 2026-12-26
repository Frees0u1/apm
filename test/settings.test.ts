import assert from "node:assert/strict";
import { test } from "node:test";
import { boardSettingsDirty, checkoutPatch, draftingChoice, isRepoSwitch, keepCheckouts, isAutomatic, settingsSchema, webBoardUrl, type BoardDraft } from "../shared/contracts.ts";
import { menuPlacement } from "../client/tokens.ts";

const saved = settingsSchema.parse({ repos: ["a/b"], ghUser: "me", statsCheckouts: { "a/b": "/x" } });
const draft = (patch: Partial<BoardDraft>): BoardDraft => ({ ...saved, ...patch });

test("boardSettingsDirty: false for an untouched form", () => {
  assert.equal(boardSettingsDirty(saved, draft({})), false);
});

test("boardSettingsDirty: true when any field differs", () => {
  const patches: Partial<BoardDraft>[] = [
    { repos: ["a/b", "c/d"] }, { ghUser: "you" }, { ghPath: "/usr/bin/gh" },
    { requests: { provider: "claude", model: "" } }, { requests: { provider: "", model: "m" } },
    { webhook: { ...saved.webhook, enabled: true } }, { webhook: { ...saved.webhook, notify: true } },
    { sidebar: "rich" },
    { web: { ...saved.web, enabled: true } }, { web: { ...saved.web, host: "100.64.1.2" } },
    { web: { ...saved.web, port: 9000 } }, { web: { ...saved.web, allowPublic: true } },
  ];
  for (const p of patches) assert.equal(boardSettingsDirty(saved, draft(p)), true, JSON.stringify(p));
});

test("webBoardUrl: formats IPv4, hostnames, trimmed input, and bracketed IPv6", () => {
  assert.equal(webBoardUrl({ host: "127.0.0.1", port: 8790 }), "http://127.0.0.1:8790");
  assert.equal(webBoardUrl({ host: "localhost", port: 8790 }), "http://localhost:8790");
  assert.equal(webBoardUrl({ host: " 100.64.1.2 ", port: 9090 }), "http://100.64.1.2:9090");
  assert.equal(webBoardUrl({ host: "::1", port: 8790 }), "http://[::1]:8790");
  assert.equal(webBoardUrl({ host: "fd00::1", port: 9000 }), "http://[fd00::1]:9000");
  assert.equal(webBoardUrl({ host: "[::1]", port: 8790 }), "http://[::1]:8790");
});

test("settings: sidebar defaults to lite, also for stored settings without the key (#868)", () => {
  assert.equal(settingsSchema.parse({}).sidebar, "lite");
  assert.equal(settingsSchema.parse({ repos: ["a/b"], ghUser: "me" }).sidebar, "lite");
  assert.equal(settingsSchema.parse({ sidebar: "rich" }).sidebar, "rich");
  assert.equal(settingsSchema.safeParse({ sidebar: "huge" }).success, false);
});

test("boardSettingsDirty: the Board form has no checkout paths, so a Stats save never makes it dirty (#936)", () => {
  const moved = settingsSchema.parse({ ...saved, statsCheckouts: checkoutPatch(saved.statsCheckouts, "a/b", "/y") });
  assert.equal(boardSettingsDirty(moved, draft({})), false);
});

test("boardSettingsDirty: the stored (normalized) values of a save are clean, so Save reads Saved", () => {
  const typed = { ...saved, webhook: { ...saved.webhook, path: " /hook " } };
  assert.equal(boardSettingsDirty(saved, typed), true);
  const stored = settingsSchema.parse({ ...saved, webhook: typed.webhook });
  assert.equal(boardSettingsDirty(stored, stored), false);
});

test("checkoutPatch: sets, changes and clears one repository's path and leaves the others (#936)", () => {
  const all = { "a/b": "/x", "c/d": "/z" };
  assert.deepEqual(checkoutPatch(all, "a/b", " /y "), { "c/d": "/z", "a/b": "/y" });
  assert.deepEqual(checkoutPatch(all, "e/f", "/w"), { "a/b": "/x", "c/d": "/z", "e/f": "/w" });
  assert.deepEqual(checkoutPatch(all, "a/b", "  "), { "c/d": "/z" });
  assert.deepEqual(checkoutPatch(all, "A/B", "/y"), { "c/d": "/z", "A/B": "/y" }, "the key matches case-insensitively, as the server lookup does");
});

test("a Board save writes back the latest checkouts: its settings come from the store, not the form (#936)", () => {
  // The Board form spreads the live settings and overlays only its own fields, so a path Stats saved meanwhile survives.
  const live = settingsSchema.parse({ ...saved, statsCheckouts: checkoutPatch(saved.statsCheckouts, "a/b", "/new") });
  const next = settingsSchema.parse({ ...live, sidebar: "rich" });
  assert.deepEqual(next.statsCheckouts, { "a/b": "/new" });
});

test("keepCheckouts: drops removed repositories only, and matches names without regard to case (#936)", () => {
  const all = { "Owner/Repo": "/x", "gone/repo": "/z" };
  assert.deepEqual(keepCheckouts(all, ["owner/repo"]), { "Owner/Repo": "/x" }, "renaming the list entry's case keeps the override");
  assert.deepEqual(keepCheckouts(all, []), {});
  assert.deepEqual(keepCheckouts(all, ["Owner/Repo", "gone/repo"]), all);
});

test("isRepoSwitch: only a choice of another repository moves the board, so only it asks about edits (#936)", () => {
  assert.equal(isRepoSwitch("a/b", "a/b"), false, "the sheet offers the current repository too");
  assert.equal(isRepoSwitch("A/B", "a/b"), false, "names match without regard to case");
  assert.equal(isRepoSwitch("c/d", "a/b"), true);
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
