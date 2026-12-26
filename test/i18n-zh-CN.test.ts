// The zh-CN parts (client/i18n/zh-CN): each part holds its own prefixes, keeps the kept terms and placeholders,
// and a part in `complete` has every English key of its prefixes. The catalog is not registered yet.
import assert from "node:assert/strict";
import test from "node:test";
import en, { type Message } from "../client/i18n/catalogs/en.ts";
import sharedEn from "../shared/i18n/catalogs/en.mjs";
import apm from "../client/i18n/zh-CN/apm.ts";
import forYou from "../client/i18n/zh-CN/for-you.ts";
import settings from "../client/i18n/zh-CN/settings.ts";
import shell from "../client/i18n/zh-CN/shell.ts";
import tasks from "../client/i18n/zh-CN/tasks.ts";
import { formProblems } from "./i18n-catalog-check.ts";

const PARTS: Record<string, { messages: object; prefixes: string[] }> = {
  settings: { messages: settings, prefixes: ["settings.", "common.", "i18n.", "about."] },
  "for-you": { messages: forYou, prefixes: ["needsYou.", "review.", "supervisor.", "inFlight.", "merged."] },
  tasks: { messages: tasks, prefixes: ["tasks.", "brief.", "requests."] },
  apm: { messages: apm, prefixes: ["engine.", "runs.", "agents."] },
  shell: { messages: shell, prefixes: ["stats.", "shell.", "sidebar.", "docs.", "board.", "kit."] },
};
// The parts that have every English key of their prefixes. A child adds its part here when it is done.
const complete = ["settings", "tasks", "for-you", "apm", "shell"];

// The English keys of the board client: all of them, minus the shared `kit.*` keys that the board server and engine own.
const sharedKeys = new Set(Object.keys(sharedEn.messages));
const clientKeys = Object.keys(en.messages).filter((k) => !sharedKeys.has(k));
const clientKeySet = new Set(clientKeys);
const partOf =(key: string): string[] => Object.keys(PARTS).filter((p) => PARTS[p].prefixes.some((x) => key.startsWith(x)));

test("each English client key belongs to exactly one part", () => {
  const segments = new Set(clientKeys.map((k) => k.split(".")[0] + "."));
  for (const segment of segments) {
    const owners = Object.keys(PARTS).filter((p) => PARTS[p].prefixes.includes(segment));
    assert.equal(owners.length, 1, `prefix ${segment} is in ${owners.length} parts`);
  }
  for (const key of clientKeys) assert.equal(partOf(key).length, 1, `key ${key} is in ${partOf(key).length} parts`);
});

test("no part has a key outside its prefixes or a key that English lacks", () => {
  for (const [name, part] of Object.entries(PARTS)) {
    for (const key of Object.keys(part.messages)) {
      assert.ok(clientKeySet.has(key), `${name}: key ${key} is not a client key of English`);
      assert.deepEqual(partOf(key), [name], `${name}: key ${key} is outside its prefixes`);
    }
  }
});

test("a shared kit key is not a client key, so a part that holds one fails check 2", () => {
  const shared = Object.keys(sharedEn.messages)[0];
  assert.ok(shared in en.messages, "the shared key is in the English catalog");
  assert.equal(clientKeySet.has(shared), false);
});

test("each part keeps the kept terms and the placeholders of English", () => {
  for (const [name, part] of Object.entries(PARTS)) assert.deepEqual(formProblems(`zh-CN/${name}`, part.messages, en.messages), [], name);
});

test("each complete part has every English client key of its prefixes", () => {
  for (const name of complete) {
    const have = PARTS[name].messages;
    const missing = clientKeys.filter((k) => partOf(k)[0] === name && !(k in have));
    assert.deepEqual(missing, [], `${name} lacks keys`);
  }
});

test("each complete part has no extra key, and a plural English key has a value with only the other form", () => {
  for (const name of complete) {
    const have = PARTS[name].messages as Record<string, Message>;
    assert.equal(Object.keys(have).length, clientKeys.filter((k) => partOf(k)[0] === name).length, `${name}: key count`);
    for (const [key, value] of Object.entries(have)) {
      if (typeof value !== "string") assert.deepEqual(Object.keys(value), ["other"], `${name}: ${key}`);
    }
    for (const key of clientKeys) {
      const source = (en.messages as Record<string, Message>)[key];
      if (partOf(key)[0] !== name || typeof source === "string") continue;
      const value = have[key];
      assert.equal(typeof value, "object", `${name}: plural key ${key} is not an object`);
      assert.deepEqual(Object.keys(value as object), ["other"], `${name}: plural key ${key}`);
    }
  }
});
