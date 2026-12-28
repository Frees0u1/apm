// The Settings form draft reducer (client/settings-draft.ts): every transition SettingsView.tsx dispatches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { draftReducer, initialDraft, type Draft, type DraftAction } from "../client/settings-draft.ts";
import { saveTargetOf } from "../shared/panel-settings.ts";
import type { ConfigView } from "../shared/panel.ts";
import type { Settings } from "../shared/contracts.ts";

test("both layouts save the zone in machine settings", () => {
  for (const layout of ["legacy", "machine"]) {
    const view = { selection: { layout }, sources: {} } as ConfigView;
    assert.deepEqual(saveTargetOf(view, "report.timeZone"), { to: "settings" });
  }
});

const run = (s: Draft, ...actions: DraftAction[]) => actions.reduce(draftReducer, s);
const stored = {
  ghUser: "octo", ghPath: "/usr/bin/gh", repos: ["acme/a"], requests: { provider: "", model: "" }, sidebar: "lite",
  webhook: { enabled: true, notify: false },
  web: { enabled: false, host: "127.0.0.1", port: 8790, allowPublic: false },
} as unknown as Settings;

test("the first draft holds the stored values, no errors and key 0", () => {
  assert.deepEqual(initialDraft(stored), {
    ghUser: "octo", ghPath: "/usr/bin/gh", repos: ["acme/a"], requests: stored.requests, notify: false, sidebar: "lite", web: stored.web, gen: 0, errors: {},
  });
});

test("edit sets one field; a new account, gh path or web value drops the error beside it", () => {
  const s = run(initialDraft(stored), { type: "invalid", errors: { ghUser: "u", ghPath: "p", repos: "r", webHost: "wh", webPort: "wp", other: "o" } });
  const user = run(s, { type: "edit", field: "ghUser", value: "hub" });
  assert.equal(user.ghUser, "hub");
  assert.deepEqual(user.errors, { ghUser: undefined, ghPath: "p", repos: "r", webHost: "wh", webPort: "wp", other: "o" });
  const path = run(s, { type: "edit", field: "ghPath", value: "/opt/gh" });
  assert.equal(path.ghPath, "/opt/gh");
  assert.equal(path.errors.ghPath, undefined);
  assert.equal(path.errors.ghUser, "u");
  const web = run(s, { type: "edit", field: "web", value: { ...stored.web, port: 8791 } });
  assert.equal(web.web.port, 8791);
  assert.equal(web.errors.webHost, undefined);
  assert.equal(web.errors.webPort, undefined);
  assert.equal(web.errors.ghUser, "u");
  assert.equal(web.errors.repos, "r");
  assert.equal(web.gen, 0);
  // The other fields keep every error.
  const repos = run(s, { type: "edit", field: "repos", value: ["acme/b"] }, { type: "edit", field: "notify", value: true }, { type: "edit", field: "sidebar", value: "rich" },
    { type: "edit", field: "requests", value: { provider: "claude", model: "" } as Settings["requests"] });
  assert.deepEqual(repos.repos, ["acme/b"]);
  assert.equal(repos.notify, true);
  assert.equal(repos.sidebar, "rich");
  assert.equal(repos.requests.provider, "claude");
  assert.deepEqual(repos.errors, s.errors);
  assert.equal(repos.gen, 0, "an edit does not remount the text fields");
});

test("invalid replaces the errors; clearErrors drops them", () => {
  const s = run(initialDraft(stored), { type: "invalid", errors: { other: "o" } }, { type: "invalid", errors: { repos: "Choose at least one repository" } });
  assert.deepEqual(s.errors, { repos: "Choose at least one repository" });
  assert.deepEqual(run(s, { type: "clearErrors" }).errors, {});
});

test("load (Save success and Discard) sets every field, clears the errors and remounts the text fields", () => {
  const edited = run(initialDraft(stored), { type: "edit", field: "ghUser", value: "hub" }, { type: "edit", field: "notify", value: true }, { type: "invalid", errors: { other: "o" } });
  const discarded = run(edited, { type: "load", settings: stored });
  assert.deepEqual(discarded, { ...initialDraft(stored), gen: 1 });
  const saved = { ...stored, ghUser: "hub", repos: ["acme/a", "acme/b"], webhook: { enabled: true, notify: true } } as Settings;
  assert.deepEqual(run(discarded, { type: "load", settings: saved }), { ...initialDraft(saved), gen: 2 });
});

test("SettingsView has no repeated block of six setters: Save and Discard both load", () => {
  const src = readFileSync(new URL("../client/SettingsView.tsx", import.meta.url), "utf8");
  assert.equal(src.match(/dispatch\(\{ type: "load", settings: /g)?.length, 2);
  assert.doesNotMatch(src, /setGhUser|setGhPath|setNotify|setSidebar|setGen/);
});
