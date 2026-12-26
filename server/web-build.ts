// Runs the browser page build (web/build.mjs) for the web board server. Paseo bundles the plugin server from client/,
// server/ and shared/ and evaluates it from memory, so the build script (which needs esbuild and the plugin's own
// node_modules) runs as a child process of the plugin's own Node, found through the bundled CLI like the engine is.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { locateCli } from "./stats.ts";

const execFileP = promisify(execFile);
const BUILD_TIMEOUT_MS = 5 * 60_000;

type Run = (bin: string, args: string[]) => Promise<void>;
type WebBuildDeps = {
  // The plugin's bin/apm-flow.mjs (the root of the plugin is two folders up).
  cli(): Promise<string | null>;
  exists(file: string): boolean;
  run: Run;
};

const runNode: Run = async (bin, args) => {
  await execFileP(bin, args, { timeout: BUILD_TIMEOUT_MS, maxBuffer: 1 << 24, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
};

// The last stderr line of a failed child, else its message: the line that build.mjs prints.
const reason = (e: unknown) => {
  const err = e as { killed?: boolean; stderr?: string; message: string };
  if (err.killed) return `the build timed out after ${BUILD_TIMEOUT_MS / 60_000} minutes`;
  return (err.stderr || err.message).trim().split("\n").filter(Boolean).at(-1) ?? err.message;
};

// Returns the build function for createWebBoard: it builds the page into `outDir`, or rejects with the reason.
export function webBuilder(outDir: string, deps: Partial<WebBuildDeps> = {}): () => Promise<void> {
  const cli = deps.cli ?? (() => locateCli());
  const exists = deps.exists ?? existsSync;
  const run = deps.run ?? runNode;
  return async () => {
    const found = await cli();
    const script = found ? join(dirname(dirname(found)), "web", "build.mjs") : null;
    if (!script || !exists(script)) throw new Error("Couldn't find the plugin's web/build.mjs next to the bundled apm-flow");
    try {
      // Paseo's plugin process may be its Electron helper (ELECTRON_RUN_AS_NODE makes it act as Node); `node` is the fallback.
      await run(process.execPath, [script, outDir]).catch((e: { code?: string }) => (e.code === "ENOENT" || e.code === "EACCES" ? run("node", [script, outDir]) : Promise.reject(e)));
    } catch (e) {
      throw new Error(reason(e));
    }
  };
}
