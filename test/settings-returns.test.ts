// The return paths and reads of Settings at source level (the board has no render test host): each check names the rule it keeps.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = (file: string) => readFileSync(new URL(`../client/${file}`, import.meta.url), "utf8");

test("A write refreshes the key list too: one refresh path reads the configuration, the rule lists and the key list", () => {
  const src = source("ApmSettings.tsx");
  assert.match(src, /const refreshConfig = [^;]*writeRefreshKeys\(repo\)/s);
  // The Run settings page and the Permissions page use it, so no write leaves Sources, Repository or Kit out of date.
  assert.equal((src.match(/refreshConfig\(qc, repo\)/g) ?? []).length, 2);
});

test("Run settings and the key lists read through one hook that compares the revisions of the two reads", () => {
  assert.match(source("settings-reads.ts"), /readsDiffer\(v, k\)/);
  assert.match(source("ApmSettings.tsx"), /useConfigReads\(repo, "view"\)/);
  assert.match(source("SettingsLevels.tsx"), /useConfigReads\(repo, "keys"\)/);
});

test("Both key lists show the errors of the read and a failed refresh, each with Retry", () => {
  const src = source("SettingsLevels.tsx");
  assert.equal((src.match(/<Problems q=\{q\} keys=\{keys\}/g) ?? []).length, 2);
  assert.match(src, /keyProblems\(keys,/);
  assert.match(src, /onRetry=\{\(\) => void q\.refetch\(\)\}/);
});

test("About's Fix in Settings shows Board preferences before it asks for the scroll and focus", () => {
  const src = source("SettingsView.tsx");
  assert.match(src, /const fixGitHub = \(\) => \{ remember\.skip\(\); setAbout\(false\); toBoard\(\); setShowGitHub\(true\); \}/);
  assert.match(src, /const fixWeb = \(\) => \{ remember\.skip\(\); setAbout\(false\); toBoard\(\); setShowWeb\(true\); \}/);
});

test("Repository values parks About: Back shows About again and focus returns to the button that opened the group", () => {
  const src = source("SettingsView.tsx");
  assert.match(src, /onRepository=\{\(\) => \{ rememberParked\(\); setAbout\("parked"\)/);
  assert.match(src, /const back = about === "parked" \? \(\) => setAbout\("open"\) : onBack/);
  assert.match(src, /useFocusReturn\(about === "parked"\)/);
});

test("Runs › Change scrolls Run settings to Capacity and the Machine page link to the profile", () => {
  assert.match(source("SettingsView.tsx"), /to: target\.target === "profile" \? "profile" as const : "capacity" as const/);
  assert.match(source("ApmSettings.tsx"), /g === "Capacity" \? laidOut\("capacity"\)/);
});
