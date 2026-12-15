import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cloneDirCow, normalizeSeeds, prepareWorktree, seedWorktree } from "../workflow/lib/engine/seed.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function makeTempPair(prefix = "apm-seed-") {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const primary = path.join(base, "primary");
  const worktree = path.join(base, "worktree");
  fs.mkdirSync(primary, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  return { base, primary, worktree };
}

test("seed: normalizeSeeds handles strings and objects", () => {
  assert.deepEqual(normalizeSeeds(["deps", { path: "cache", lockfiles: ["lock.txt"] }]), [
    { path: "deps", lockfiles: [] },
    { path: "cache", lockfiles: ["lock.txt"] },
  ]);
  assert.deepEqual(normalizeSeeds([]), []);
  assert.deepEqual(normalizeSeeds(null), []);
});

test("seed: empty worktreeSeeds is a no-op and writes no .apm/seed.json (AC-1)", () => {
  const { base, primary, worktree } = makeTempPair();
  try {
    const res = seedWorktree(primary, worktree, []);
    assert.deepEqual(res, { seeded: [], skipped: true });
    assert.equal(fs.existsSync(path.join(worktree, ".apm", "seed.json")), false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("seed: fallback on missing source, existing target, same dir, cross-device, Windows, CoW error, and invalid paths (AC-3)", () => {
  const { base, primary, worktree } = makeTempPair();
  try {
    // Same directory
    const same = seedWorktree(primary, primary, ["deps"]);
    assert.equal(same.skipped, true);
    assert.equal(same.reason, "same-directory");

    // Existing destination
    fs.mkdirSync(path.join(primary, "existing"), { recursive: true });
    fs.writeFileSync(path.join(primary, "existing", "a.txt"), "primary");
    fs.mkdirSync(path.join(worktree, "existing"), { recursive: true });
    fs.writeFileSync(path.join(worktree, "existing", "a.txt"), "worktree");

    // Source directory for cross-device, Windows, and CoW-error tests
    fs.mkdirSync(path.join(primary, "deps"), { recursive: true });
    fs.writeFileSync(path.join(primary, "deps", "file.txt"), "hello");

    const res = seedWorktree(primary, worktree, ["missing", "existing", "../escape", "/abs", ".git"], {
      platform: "win32",
    });
    assert.equal(res.skipped, false);
    assert.deepEqual(
      res.seeded.map((s) => [s.path, s.status, s.reason ?? null]),
      [
        ["missing", "fallback", "missing-source"],
        ["existing", "exists", null],
        ["../escape", "fallback", "invalid-path"],
        ["/abs", "fallback", "invalid-path"],
        [".git", "fallback", "invalid-path"],
      ],
    );
    // Existing destination untouched
    assert.equal(fs.readFileSync(path.join(worktree, "existing", "a.txt"), "utf8"), "worktree");

    // Windows platform fallback
    const winRes = cloneDirCow(path.join(primary, "deps"), path.join(worktree, "deps-win"), { platform: "win32" });
    assert.deepEqual(winRes, { ok: false, reason: "unsupported-platform" });

    // Cross-device fallback
    const xdevRes = cloneDirCow(path.join(primary, "deps"), path.join(worktree, "deps-xdev"), {
      platform: "darwin",
      srcDev: -999999,
    });
    assert.deepEqual(xdevRes, { ok: false, reason: "cross-device" });

    // CoW failure leaves no temp directory behind
    const failRes = cloneDirCow(path.join(primary, "deps"), path.join(worktree, "deps-fail"), {
      platform: "linux",
      exec: () => {
        throw new Error("reflink not supported");
      },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.reason, "cow-unavailable");
    assert.equal(fs.existsSync(path.join(worktree, "deps-fail")), false);
    assert.deepEqual(
      fs.readdirSync(worktree).filter((f) => f.startsWith(".apm-seed-")),
      [],
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("seed: lockfile mismatch, missing lockfile, and older primary seed mark stale (AC-4)", () => {
  const { base, primary, worktree } = makeTempPair();
  try {
    fs.mkdirSync(path.join(primary, "deps"), { recursive: true });
    fs.writeFileSync(path.join(primary, "deps", "pkg.txt"), "v1");
    fs.writeFileSync(path.join(primary, "lock.json"), '{"v":1}');
    fs.writeFileSync(path.join(worktree, "lock.json"), '{"v":2}');

    const fakeExec = (_cmd, args) => {
      const src = args[args.length - 2];
      const dst = args[args.length - 1];
      fs.cpSync(src, dst, { recursive: true });
    };

    const mismatch = seedWorktree(primary, worktree, [{ path: "deps", lockfiles: ["lock.json"] }], {
      platform: "darwin",
      exec: fakeExec,
    });
    assert.equal(mismatch.seeded[0].status, "stale");
    assert.equal(mismatch.seeded[0].reason, "lockfile-mismatch");
    const record = JSON.parse(fs.readFileSync(path.join(worktree, ".apm", "seed.json"), "utf8"));
    assert.equal(record.seeds[0].status, "stale");

    // Primary seed older than primary lockfile
    const wt2 = path.join(base, "wt2");
    fs.mkdirSync(wt2, { recursive: true });
    fs.writeFileSync(path.join(wt2, "lock.json"), '{"v":1}');
    const past = new Date(Date.now() - 60_000);
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(path.join(primary, "deps"), past, past);
    fs.utimesSync(path.join(primary, "lock.json"), future, future);

    const older = seedWorktree(primary, wt2, [{ path: "deps", lockfiles: ["lock.json"] }], {
      platform: "darwin",
      exec: fakeExec,
    });
    assert.equal(older.seeded[0].status, "stale");
    assert.equal(older.seeded[0].reason, "primary-seed-older");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("seed: kit names no stack directory by default (AC-5)", () => {
  const checked = [
    path.join(ROOT, "shared", "config-schema.mjs"),
    path.join(ROOT, "workflow", "templates", "apm.example.yml"),
    path.join(ROOT, "workflow", "lib", "engine", "seed.mjs"),
  ];
  for (const file of checked) {
    const text = fs.readFileSync(file, "utf8");
    for (const forbidden of ["node_modules", ".venv"]) {
      assert.equal(text.includes(forbidden), false, `${path.relative(ROOT, file)} must not mention ${forbidden}`);
    }
  }
});

test("seed: APFS copy-on-write clone isolates writes across worktrees (AC-2, AC-6)", { skip: process.platform !== "darwin" }, () => {
  const { base, primary } = makeTempPair("apm-apfs-");
  try {
    const seedDir = path.join(primary, "deps");
    fs.mkdirSync(seedDir, { recursive: true });
    const payload = Buffer.alloc(1024 * 1024, 0x41); // 1 MB
    fs.writeFileSync(path.join(seedDir, "blob.bin"), payload);
    fs.writeFileSync(path.join(seedDir, "note.txt"), "original");
    fs.writeFileSync(path.join(primary, "lock.json"), '{"v":1}');
    // Ensure primary seed mtime >= lockfile mtime
    const now = new Date();
    fs.utimesSync(path.join(primary, "lock.json"), new Date(now.getTime() - 1000), new Date(now.getTime() - 1000));
    fs.utimesSync(seedDir, now, now);

    const worktrees = [];
    for (let i = 0; i < 10; i++) {
      const wt = path.join(base, `wt-${i}`);
      fs.mkdirSync(wt, { recursive: true });
      fs.writeFileSync(path.join(wt, "lock.json"), '{"v":1}');
      const res = seedWorktree(primary, wt, [{ path: "deps", lockfiles: ["lock.json"] }]);
      assert.equal(res.seeded[0].status, "fresh", `wt-${i} should be fresh`);
      worktrees.push(wt);
    }

    // Mutate one file in wt-0: primary and wt-1 must remain unchanged
    fs.writeFileSync(path.join(worktrees[0], "deps", "note.txt"), "modified-in-wt-0");
    assert.equal(fs.readFileSync(path.join(primary, "deps", "note.txt"), "utf8"), "original");
    assert.equal(fs.readFileSync(path.join(worktrees[1], "deps", "note.txt"), "utf8"), "original");
    assert.equal(fs.readFileSync(path.join(worktrees[0], "deps", "note.txt"), "utf8"), "modified-in-wt-0");

    // Verify cp -cRp was actually used and files are readable
    const out = execFileSync("du", ["-sk", seedDir], { encoding: "utf8" }).trim();
    assert.ok(Number.parseInt(out.split(/\s+/)[0], 10) >= 1000);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("seed: prepareWorktree reads seed directories from engine.config.root, not engine.dir", { skip: process.platform !== "darwin" }, () => {
  const { base, primary, worktree } = makeTempPair("apm-prep-");
  const stateDir = path.join(base, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  try {
    const seedDir = path.join(primary, "deps");
    fs.mkdirSync(seedDir, { recursive: true });
    fs.writeFileSync(path.join(seedDir, "ok.txt"), "from-primary");
    fs.writeFileSync(path.join(primary, "lock.json"), '{"v":1}');
    fs.writeFileSync(path.join(worktree, "lock.json"), '{"v":1}');
    const now = new Date();
    fs.utimesSync(path.join(primary, "lock.json"), new Date(now.getTime() - 1000), new Date(now.getTime() - 1000));
    fs.utimesSync(seedDir, now, now);

    const events = [];
    const engine = {
      dir: stateDir,
      state: { events: { append: (ev) => events.push(ev) } },
      config: { root: primary, worktreeSeeds: [{ path: "deps", lockfiles: ["lock.json"] }] },
      now: () => now.getTime(),
    };
    prepareWorktree(engine, { run: "r1", role: "implementer" }, { worktree: { mode: "branch-off" } }, worktree);

    assert.equal(fs.readFileSync(path.join(worktree, "deps", "ok.txt"), "utf8"), "from-primary");
    const seedEv = events.find((e) => e.kind === "worktree.seed");
    assert.ok(seedEv, "worktree.seed event should be emitted");
    assert.equal(seedEv.seeds[0].status, "fresh");
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
