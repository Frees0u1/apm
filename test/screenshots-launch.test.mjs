import assert from "node:assert/strict";
import test from "node:test";
import { launchBrowser, sandboxLaunchHint } from "../scripts/screenshots/launch.mjs";

const closed = new Error("browserType.launch: Target page, context or browser has been closed\nBrowser logs: ...");
const failing = { launch: async () => { throw closed; } };

test("a Chrome start that fails in the Codex sandbox names the step outside the sandbox", async () => {
  await assert.rejects(launchBrowser(failing, {}, { CODEX_SANDBOX: "seatbelt" }), (e) => {
    assert.match(e.message, /cannot start inside the Codex sandbox/);
    assert.match(e.message, /require_escalated/);
    assert.match(e.message, /Playwright: browserType\.launch: Target page, context or browser has been closed$/);
    assert.equal(e.cause, closed);
    return true;
  });
});

test("outside the Codex sandbox the Playwright error passes through unchanged", async () => {
  await assert.rejects(launchBrowser(failing, {}, {}), (e) => e === closed);
  assert.equal(sandboxLaunchHint({ CODEX_SANDBOX: "landlock" }), null);
});

test("a Chrome start that works returns the browser and passes the options", async () => {
  let seen = null;
  const browser = await launchBrowser({ launch: async (o) => ((seen = o), "browser") }, { executablePath: "/chrome" }, { CODEX_SANDBOX: "seatbelt" });
  assert.equal(browser, "browser");
  assert.deepEqual(seen, { executablePath: "/chrome" });
});
