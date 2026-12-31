// scripts/hot-update.mjs quiets the engine around the swap: slow builds first, the CLI install, skills, plugin swap and
// reload inside the quiet window, the marker lifted after the reload and on every way out.
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

const src = fs.readFileSync(new URL("../scripts/hot-update.mjs", import.meta.url), "utf8");
const at = (needle) => {
  const i = src.indexOf(needle);
  assert.ok(i >= 0, `hot-update.mjs lacks ${needle}`);
  return i;
};

test("hot-update: builds, then quiesce --wait, then install/skills/swap/reload, then quiesce --off", () => {
  const order = [
    at("node scripts/pack-main.mjs"),
    at("npm\", [\"ci\", \"--include=dev\""),
    at("refreshRepoBase(dir)"),
    at("checkRegisteredConfigs({"),
    at("[cliOf(staging), \"labels\", \"sync\"]"),
    at("quiesce([\"--for\", \"15m\", \"--reason\", \"hot-update\", \"--wait\"])"),
    at("run(\"npm\", [\"install\", \"-g\", archive])"),
    at("\"skills\", \"update\""),
    at("run(\"paseo\", [\"plugin\", \"reload\", \"apm\"])"),
    at("lift();\n}"),
    at("\"doctor\", \"--offline\""),
  ];
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test("hot-update: the marker is lifted on failure and on exit", () => {
  assert.match(src, /const fail = [\s\S]*?lift\(\);\s*process\.exit\(1\)/);
  assert.match(src, /process\.on\("exit", lift\)/);
  assert.match(src, /\["SIGINT", "SIGTERM"\][\s\S]*?lift\(\);\s*process\.exit\(130\)/);
});

test("hot-update: the end line names the engine's fresh supervisor and the restart of a claiming chat (#2124)", () => {
  assert.match(src, /starts a fresh supervisor at the next due brief/);
  assert.match(src, /your own chat \(a claim\)[^`]*restart it/);
});
