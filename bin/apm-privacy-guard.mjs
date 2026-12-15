#!/usr/bin/env node
import { checkGhWrite } from "../server/gh-write-privacy.mjs";

try {
  checkGhWrite(process.argv.slice(2));
} catch (error) {
  // Helpers provide category-only errors and must not reveal rejected input.
  process.stderr.write(`apm-flow: ${error.message}\n`);
  process.exitCode = 1;
}
