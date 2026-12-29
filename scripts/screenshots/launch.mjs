// Starts Chrome for scripts/screenshots/run.mjs. Inside the Codex sandbox on macOS (CODEX_SANDBOX=seatbelt) Chrome stops at
// start: its browser process registers a Mach service, which the Seatbelt policy denies (bootstrap_check_in ... Permission
// denied (1100), then SIGABRT). No Chrome flag avoids it. The fix is to run the command outside the sandbox, which the
// broker decides as it does for every other provider. So the failure names that step instead of a bare Playwright error.
import { firstLine } from "../../shared/helpers.mjs";

// The hint for a Chrome start that failed inside the Codex sandbox, or null outside it. Any start failure there gets the
// hint: the step it names (run outside the sandbox) is the right next step for each of them.
export function sandboxLaunchHint(env = process.env) {
  if (env.CODEX_SANDBOX !== "seatbelt") return null;
  return [
    "Chrome cannot start inside the Codex sandbox (macOS Seatbelt denies the Mach service that Chrome registers).",
    "Run the same command again outside the sandbox: request sandbox_permissions \"require_escalated\" with a short justification.",
    "The APM broker decides the request as it does for the other providers. Do not report failed for this error.",
  ].join("\n");
}

// chromium.launch(options), with the sandbox hint in front of the error when Chrome could not start in the Codex sandbox.
export async function launchBrowser(chromium, options, env = process.env) {
  try {
    return await chromium.launch(options);
  } catch (e) {
    const hint = sandboxLaunchHint(env);
    if (!hint) throw e;
    throw new Error(`${hint}\n\nPlaywright: ${firstLine(e)}`, { cause: e });
  }
}
