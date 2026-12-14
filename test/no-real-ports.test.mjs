// No test opens a real port or socket (CONTRIBUTING.md "Tests"): a provider's sandbox may refuse listening, and a
// fixed port collides with another agent's run of the suite on the same machine. Inject the boundary and fake it
// (the webhook tests pass a fake `createServer`). This guard scans the suite's own sources so a real listener
// cannot come back; it reads text only and opens nothing itself.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SELF = path.basename(fileURLToPath(import.meta.url));

// The shapes a real listener or client takes in a test file. A fake's method definition (`listen(port, host, done)`
// in webhook.test.ts) is not a call and does not match; a type-only `node:http` import opens nothing.
const BANNED = [
  [/\.listen\s*\(/, "calls .listen() on a server"],
  [/^\s*import\s+(?!type\b)[^;]*?from\s+["']node:(?:net|http)["']/m, "imports node:net or node:http for a value (a type-only import is fine)"],
  [/^\s*import\s+["']node:(?:net|http)["']/m, "imports node:net or node:http for its side effects"],
  [/\bnet\.connect\s*\(|\bcreateConnection\s*\(|\bnew\s+WebSocket\s*\(/, "opens a socket or websocket"],
  [/\bfetch\s*\(\s*[`"']https?:\/\/(?:127\.0\.0\.1|localhost)\b/, "fetches a localhost address"],
];

test("no test file opens a real port or socket", () => {
  const files = fs.readdirSync(TEST_DIR).filter((f) => /\.(?:test\.(?:mjs|ts)|mjs)$/.test(f) && f !== SELF).sort();
  assert.ok(files.length > 20, "the scan reads the suite");
  const hits = [];
  for (const file of files) {
    const text = fs.readFileSync(path.join(TEST_DIR, file), "utf8");
    for (const [pattern, what] of BANNED) if (pattern.test(text)) hits.push(`${file}: ${what}`);
  }
  assert.deepEqual(hits, [], "fake the network boundary instead (webhook.test.ts shows how)");
});
