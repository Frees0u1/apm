import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEPLOYMENTS_FILE, readDeployments, readDeploymentsFromFile } from "../server/deployments.ts";

test("server deployments: reads deployments.jsonl read-only, newest first, case-insensitive repo", async () => {
  const root = mkdtempSync(join(tmpdir(), "apm-srv-deploy-"));
  try {
    const dir = join(root, "apm", "acme-widgets");
    mkdirSync(dir, { recursive: true });
    const older = {
      id: "1111111-20261206T010000Z",
      repo: "acme/widgets",
      sha: "1111111",
      ref: "main",
      status: "failed",
      startedAt: "2026-12-06T01:00:00.000Z",
      endedAt: "2026-12-06T01:01:00.000Z",
      actor: null,
      agentId: null,
      run: null,
      summary: null,
      links: [],
      failure: "timeout",
    };
    const newer = {
      id: "2222222-20261206T020000Z",
      repo: "acme/widgets",
      sha: "2222222",
      ref: "main",
      status: "succeeded",
      startedAt: "2026-12-06T02:00:00.000Z",
      endedAt: "2026-12-06T02:02:00.000Z",
      actor: "bot",
      agentId: "ag-2",
      run: "r-2",
      summary: "deployed",
      links: ["https://example.com/deploy/2"],
      failure: null,
    };
    writeFileSync(
      join(dir, DEPLOYMENTS_FILE),
      [JSON.stringify(older), "corrupt line", JSON.stringify(newer)].join("\n") + "\n",
    );

    const res = await readDeployments("Acme/Widgets", { env: { XDG_STATE_HOME: root } });
    assert.equal(res.deployments.length, 2);
    assert.equal(res.deployments[0].id, newer.id);
    assert.equal(res.deployments[1].id, older.id);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /:2: malformed JSON/);

    const limited = await readDeployments("acme/widgets", { limit: 1, env: { XDG_STATE_HOME: root } });
    assert.equal(limited.deployments.length, 1);
    assert.equal(limited.deployments[0].id, newer.id);

    const missingRepo = await readDeployments("acme/other", { env: { XDG_STATE_HOME: root } });
    assert.deepEqual(missingRepo, { deployments: [], warnings: [] });

    const missingFile = await readDeploymentsFromFile(join(root, "does-not-exist.jsonl"));
    assert.deepEqual(missingFile, { deployments: [], warnings: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
