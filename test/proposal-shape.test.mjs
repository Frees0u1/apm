import assert from "node:assert/strict";
import { test } from "node:test";
import { proposalShape, validateProposalPattern } from "../workflow/lib/proposal-shape.mjs";

test("proposals retain the subcommand and safe leading flags", () => {
  for (const [subject, shape] of [["go -C backend test ./pkg", "go -C backend test"], ["uv run pytest", "uv run pytest"], ["ruff check src", "ruff check"]]) {
    assert.deepEqual(proposalShape(subject, "implementer"), { shape, pattern: shape + " *" });
    assert.ok(validateProposalPattern(shape + " *", "implementer"));
  }
  for (const [subject, shape] of [["mcp tools/search", "mcp tools/search"], ["WebFetch https://example.org/path", "fetch example.org"]]) {
    assert.deepEqual(proposalShape(subject, "implementer"), { shape, pattern: shape });
  }
});

test("unsafe commands and patterns never reach the card", () => {
  for (const value of ["", "*", "sh -c", "python3 -c", "env go test", "sudo go test", "apm-flow status", "codex exec", "go -C ../src test", "go -C /src test", "go test && pwd", "go test > out", "go test\n", "git push origin main", "gh pr merge", "Read src", "mcp paseo/create_agent", "fetch http://example.org", "fetch https://user@example.org", "go test " + "x".repeat(161), "go test /Users/example", "uv run bash", "uv run bash *", "uv run python", "uv run *", "uv run", "npm exec", "npm exec *", "pnpm dlx sh", "poetry run node", "bundle exec"]) {
    assert.equal(proposalShape(value, "implementer"), null, value);
    assert.equal(validateProposalPattern(value, "implementer"), false, value);
  }
});
