import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { notifyCheck } from "../workflow/lib/doctor.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";

const SAFE_MAC = ["osascript", "-e", "on run argv", "-e", "display notification (item -1 of argv) with title (item 1 of argv)", "-e", "end run", "{title}", "{message}"];

test("notifyCheck passes for no command, the safe osascript form and notify-send", () => {
  for (const notify of [[], undefined, SAFE_MAC, ["notify-send", "{title}", "{message}"]]) {
    const r = notifyCheck({ notify });
    assert.equal(r.ok, true, JSON.stringify(notify));
    assert.equal(r.id, "notify.args");
  }
});

test("notifyCheck warns for a placeholder inside a script string", () => {
  for (const notify of [
    ["osascript", "-e", 'display notification "{message}" with title "{title}"'],
    ["sh", "-c", "echo {message}"],
    ["/bin/bash", "-c", "notify-send {title}"],
    ["sh", "-c", "{message}"],
    ["osascript", "-e", "{message}"],
    ["bash", "-lc", "notify-send {title}"],
    ["sh", "-ec", "echo {message}"],
    ["/usr/bin/env", "bash", "-c", "echo {message}"],
    ["env", "-i", "FOO=1", "sh", "-c", "echo {title}"],
  ]) {
    const r = notifyCheck({ notify });
    assert.equal(r.ok, false, JSON.stringify(notify));
    assert.equal(r.level, "warn");
    assert.match(r.fix, /separate arguments/);
  }
});

test("the notify example lines match in the example file and the settings template", () => {
  const lines = (file) => fs.readFileSync(path.join(PACKAGE_ROOT, file), "utf8").split("\n").filter((l) => /^#\s+(macOS|Linux):/.test(l)).map((l) => l.replace(/^#\s+/, ""));
  const repo = lines(".github/apm.example.yml");
  assert.equal(repo.length, 2);
  assert.deepEqual(repo, lines("workflow/templates/settings.yml"));
});
