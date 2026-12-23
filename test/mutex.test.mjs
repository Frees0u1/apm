import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sleepSync, withMutex } from "../workflow/lib/mutex.mjs";

const NAME = "lock";
const STALE = 30_000;
const NOW = 1_000_000_000;
const dir = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-mutex-")));
const lockFile = (d) => path.join(d, NAME);

test("mutex: runs fn, returns its value and removes its lock", () => {
  const d = dir();
  assert.equal(withMutex(d, NOW, () => (fs.existsSync(lockFile(d)) ? "held" : "free"), NAME), "held");
  assert.equal(fs.existsSync(lockFile(d)), false);
});

test("mutex: a fresh lock of another holder is busy and fn does not run", () => {
  const d = dir();
  fs.writeFileSync(lockFile(d), `${NOW - 1000} 1 aaaa`);
  let ran = false;
  assert.deepEqual(withMutex(d, NOW, () => (ran = true), NAME), { ok: false, busy: true });
  assert.equal(ran, false);
  assert.equal(fs.readFileSync(lockFile(d), "utf8"), `${NOW - 1000} 1 aaaa`, "the other holder's lock is untouched");
});

test("mutex: a lock older than the stale time is taken over and removed afterwards", () => {
  const d = dir();
  fs.writeFileSync(lockFile(d), `${NOW - STALE} 1 aaaa`);
  assert.equal(withMutex(d, NOW, () => "ran", NAME), "ran");
  assert.equal(fs.existsSync(lockFile(d)), false);
});

test("mutex: a lock created but not written is busy by its mtime, and taken over once the mtime is old", () => {
  const d = dir();
  fs.writeFileSync(lockFile(d), "");
  const at = (ms) => fs.utimesSync(lockFile(d), ms / 1000, ms / 1000);
  at(NOW - 1000);
  assert.deepEqual(withMutex(d, NOW, () => "ran", NAME), { ok: false, busy: true });
  at(NOW - STALE);
  assert.equal(withMutex(d, NOW, () => "ran", NAME), "ran");
  assert.equal(fs.existsSync(lockFile(d)), false);
});

test("mutex: a holder removes only its own lock", () => {
  const d = dir();
  const other = `${NOW} 2 bbbb`;
  assert.equal(
    withMutex(d, NOW, () => {
      fs.writeFileSync(lockFile(d), other);
      return "ran";
    }, NAME),
    "ran",
  );
  assert.equal(fs.readFileSync(lockFile(d), "utf8"), other);
});

test("mutex: a lock that can be neither created nor read is busy, not a crash", () => {
  const d = dir();
  // A directory in place of the file makes the exclusive create and the read both fail.
  fs.mkdirSync(lockFile(d));
  assert.deepEqual(withMutex(d, NOW, () => "ran", NAME), { ok: false, busy: true });
});

test("mutex: the lock is removed when fn throws", () => {
  const d = dir();
  assert.throws(() => withMutex(d, NOW, () => { throw new Error("boom"); }, NAME), /boom/);
  assert.equal(fs.existsSync(lockFile(d)), false);
});

test("mutex: a stale lock replaced by another holder before the guarded re-read is left alone and we are busy", (t) => {
  const d = dir();
  const other = `${NOW} 2 bbbb`;
  fs.writeFileSync(lockFile(d), `${NOW - STALE} 1 aaaa`);
  const originalRead = fs.readFileSync;
  let swapped = false;
  t.mock.method(fs, "readFileSync", (p, ...rest) => {
    // The second read of the lock is the re-read under the guard: another process replaced the lock just before it.
    if (!swapped && p === lockFile(d) && fs.existsSync(path.join(d, `.${NAME}.reclaim`))) {
      swapped = true;
      fs.writeFileSync(lockFile(d), other);
    }
    return originalRead(p, ...rest);
  });
  let ran = false;
  assert.deepEqual(withMutex(d, NOW, () => (ran = true), NAME), { ok: false, busy: true });
  assert.equal(ran, false);
  assert.equal(fs.readFileSync(lockFile(d), "utf8"), other, "the other holder's lock is untouched");
  assert.deepEqual(fs.readdirSync(d), [NAME], "no temporary lock or guard files remain");
});

test("mutex: a reclaim that finds the guard held is busy and leaves the stale lock", () => {
  const d = dir();
  fs.writeFileSync(lockFile(d), `${NOW - STALE} 1 aaaa`);
  fs.writeFileSync(path.join(d, `.${NAME}.reclaim`), "99");
  assert.deepEqual(withMutex(d, NOW, () => "ran", NAME), { ok: false, busy: true });
  assert.equal(fs.readFileSync(lockFile(d), "utf8"), `${NOW - STALE} 1 aaaa`);
});

test("mutex: a reclaim with a clock far ahead of the file times never sweeps its own temp file", () => {
  const d = dir();
  const future = Date.now() + 10 * STALE;
  fs.writeFileSync(lockFile(d), `${future - STALE} 1 aaaa`);
  assert.equal(withMutex(d, future, () => "ran", NAME), "ran");
  assert.deepEqual(fs.readdirSync(d), []);
});

test("mutex: a reclaim deletes leftover temp files of killed processes older than the stale time", () => {
  const d = dir();
  fs.writeFileSync(lockFile(d), `${NOW - STALE} 1 aaaa`);
  const old = path.join(d, `.${NAME}.9.dead.tmp`);
  const young = path.join(d, `.${NAME}.8.live.tmp`);
  fs.writeFileSync(old, "x");
  fs.writeFileSync(young, "x");
  fs.utimesSync(old, (NOW - STALE) / 1000, (NOW - STALE) / 1000);
  fs.utimesSync(young, (NOW - 1000) / 1000, (NOW - 1000) / 1000);
  assert.equal(withMutex(d, NOW, () => "ran", NAME), "ran");
  assert.deepEqual(fs.readdirSync(d), [path.basename(young)], "only the old leftover is removed");
});

test("mutex: a lock released between the failed create and the read is created on the second try", (t) => {
  const d = dir();
  let links = 0;
  const originalLink = fs.linkSync;
  t.mock.method(fs, "linkSync", (src, dst) => {
    // The first hard link fails as if a holder had the file, which is gone again when we inspect.
    if (dst === lockFile(d) && links++ === 0) throw Object.assign(new Error("exists"), { code: "EEXIST" });
    return originalLink(src, dst);
  });
  assert.equal(withMutex(d, NOW, () => "ran", NAME), "ran");
  assert.equal(links, 2);
  assert.deepEqual(fs.readdirSync(d), []);
});

test("mutex: release never removes or moves a lock that another holder took over, and leaves no guard", () => {
  const d = dir();
  const other = `${NOW + 1000} 2 bbbb`;
  assert.equal(
    withMutex(d, NOW, () => {
      fs.rmSync(lockFile(d));
      fs.writeFileSync(lockFile(d), other);
      return "ran";
    }, NAME),
    "ran",
  );
  assert.equal(fs.readFileSync(lockFile(d), "utf8"), other, "the new holder's lock survived release");
  assert.deepEqual(fs.readdirSync(d), [NAME], "no temporary or guard files remain");
});

test("mutex: legacy .lock directory and PID-only lock file compatibility and temp file hygiene", () => {
  // Fresh legacy directory is busy.
  const d1 = dir();
  fs.mkdirSync(lockFile(d1));
  const fresh = new Date(NOW - 1000);
  fs.utimesSync(lockFile(d1), fresh, fresh);
  assert.deepEqual(withMutex(d1, NOW, () => "ran", NAME), { ok: false, busy: true });
  assert.equal(fs.statSync(lockFile(d1)).isDirectory(), true);
  assert.deepEqual(fs.readdirSync(d1), [NAME]);

  // Stale legacy directory reclaims cleanly.
  const stale = new Date(NOW - STALE - 1000);
  fs.utimesSync(lockFile(d1), stale, stale);
  assert.equal(
    withMutex(d1, NOW, () => {
      assert.deepEqual(fs.readdirSync(d1), [NAME], "no temp files while held");
      return "reclaimed";
    }, NAME),
    "reclaimed",
  );
  assert.deepEqual(fs.readdirSync(d1), [], "no lock or temp files after release");

  // Fresh legacy PID-only lock file is busy (PID is not parsed as an epoch timestamp).
  const d2 = dir();
  fs.writeFileSync(lockFile(d2), "12345\n");
  fs.utimesSync(lockFile(d2), fresh, fresh);
  assert.deepEqual(withMutex(d2, NOW, () => "ran", NAME), { ok: false, busy: true });
  assert.equal(fs.readFileSync(lockFile(d2), "utf8"), "12345\n");
  assert.deepEqual(fs.readdirSync(d2), [NAME]);

  // Stale legacy PID-only lock file reclaims cleanly.
  fs.utimesSync(lockFile(d2), stale, stale);
  assert.equal(withMutex(d2, NOW, () => "reclaimed", NAME), "reclaimed");
  assert.deepEqual(fs.readdirSync(d2), []);
});

test("mutex: two concurrent processes reclaiming a stale lock produce exactly one holder", async () => {
  const d = dir();
  const go = path.join(os.tmpdir(), `apm-mutex-go-${process.pid}-${Date.now()}`);
  fs.writeFileSync(lockFile(d), `${NOW - STALE} 1 stale`);
  const mutexUrl = new URL("../workflow/lib/mutex.mjs", import.meta.url).href;
  const worker = (id) =>
    new Promise((resolve, reject) => {
      const code = `
        import fs from "node:fs";
        const { withMutex, sleepSync } = await import(${JSON.stringify(mutexUrl)});
        while (!fs.existsSync(${JSON.stringify(go)})) sleepSync(1);
        const r = withMutex(${JSON.stringify(d)}, ${NOW}, () => { sleepSync(1000); return "won-" + ${id}; }, ${JSON.stringify(NAME)});
        process.stdout.write(JSON.stringify(r));
      `;
      const p = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      p.stdout.on("data", (c) => (out += c));
      p.stderr.on("data", (c) => (err += c));
      p.on("exit", (c) => (c === 0 ? resolve(JSON.parse(out)) : reject(new Error(err || `exit ${c}`))));
    });
  try {
    const p1 = worker(1);
    const p2 = worker(2);
    sleepSync(40);
    fs.writeFileSync(go, "go");
    const results = await Promise.all([p1, p2]);
    const winners = results.filter((r) => typeof r === "string" && r.startsWith("won-"));
    const busy = results.filter((r) => r && r.busy === true);
    assert.equal(winners.length, 1, `expected 1 winner, got ${JSON.stringify(results)}`);
    assert.equal(busy.length, 1, `expected 1 busy, got ${JSON.stringify(results)}`);
    assert.deepEqual(fs.readdirSync(d), [], "no leftover lock or temp files");
  } finally {
    fs.rmSync(go, { force: true });
    fs.rmSync(d, { recursive: true, force: true });
  }
});
