import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { discoverRepos, formatPrune, formatRepos, pruneRegistry, readRegistry, registerRepo, registryPath, scanRepos, tryRegisterRepo, withRegistryLock, writeRegistry } from "../workflow/lib/repos.mjs";
import { PACKAGE_ROOT } from "../workflow/lib/skills.mjs";
import { useLocalProfile } from "./profile-helper.mjs";

const CLI = path.join(PACKAGE_ROOT, "bin", "apm-flow.mjs");
const TEMPLATE = fs.readFileSync(path.join(PACKAGE_ROOT, "workflow", "templates", "apm.example.yml"), "utf8");

function makeRepo(dir, { remote = null, config = "example" } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  if (remote) execFileSync("git", ["remote", "add", "origin", remote], { cwd: dir });
  if (config) {
    fs.mkdirSync(path.join(dir, ".github"), { recursive: true });
    const name = config === "personal" ? "apm.yml" : "apm.example.yml";
    fs.writeFileSync(path.join(dir, ".github", name), TEMPLATE.replace("[octocat]", "[alice]"));
  }
  return fs.realpathSync(dir);
}

function runCli(cwd, env, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    // APM's config home follows XDG_CONFIG_HOME here (test/setup.mjs sets APM_CONFIG_HOME, which would win).
    env: { ...process.env, ...env, ...(env.XDG_CONFIG_HOME ? { APM_CONFIG_HOME: path.join(env.XDG_CONFIG_HOME, "apm") } : {}) },
  });
}

test("repos: registryPath honors APM_CONFIG_HOME, then an absolute XDG_CONFIG_HOME, and resolves a relative value against the current directory", () => {
  assert.equal(registryPath({ APM_CONFIG_HOME: "/tmp/apm-home", XDG_CONFIG_HOME: "/tmp/xdg-cfg" }), path.resolve("/tmp/apm-home", "repositories.json"));
  assert.equal(registryPath({ XDG_CONFIG_HOME: "/tmp/xdg-cfg", HOME: "/tmp/home" }), path.resolve("/tmp/xdg-cfg", "apm", "repositories.json"));
  assert.equal(registryPath({ XDG_CONFIG_HOME: "relative/path", HOME: "/tmp/home" }), path.resolve("relative/path", "apm", "repositories.json"));
  assert.equal(registryPath({ HOME: "/tmp/home" }), path.resolve("/tmp/home", ".config", "apm", "repositories.json"));
});

test("repos: registry read/write, worktree normalization, rename replacement and no secrets", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-reg-"));
  const xdg = path.join(tmp, "xdg");
  const env = { XDG_CONFIG_HOME: xdg };
  try {
    // Missing registry returns empty list.
    assert.deepEqual(readRegistry({ env }), { version: 1, repos: [] });

    const repoA = makeRepo(path.join(tmp, "a"), { remote: "https://github.com/Acme/Alpha.git" });
    execFileSync("git", ["add", "."], { cwd: repoA });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoA });
    const wt = path.join(repoA, ".worktrees", "issue-1");
    execFileSync("git", ["worktree", "add", "-q", "-b", "agent/issue-1", wt], { cwd: repoA });

    // Registering from a linked worktree records the primary checkout path.
    const t1 = new Date("2026-12-06T01:00:00.000Z");
    const entry = registerRepo(wt, { env, now: t1 });
    assert.deepEqual(entry, { slug: "Acme/Alpha", path: repoA, lastSeen: "2026-12-06T01:00:00.000Z" });
    assert.deepEqual(Object.keys(entry).sort(), ["lastSeen", "path", "slug"]);

    // Re-registering refreshes lastSeen without duplicating.
    const t2 = new Date("2026-12-06T02:00:00.000Z");
    registerRepo(repoA, { env, now: t2 });
    const reg = readRegistry({ env });
    assert.equal(reg.repos.length, 1);
    assert.equal(reg.repos[0].lastSeen, "2026-12-06T02:00:00.000Z");

    // Renaming origin remote replaces the old slug entry for the same checkout path.
    execFileSync("git", ["remote", "set-url", "origin", "git@github.com:Acme/Alpha-Renamed.git"], { cwd: repoA });
    registerRepo(repoA, { env, now: t2 });
    const renamed = readRegistry({ env });
    assert.equal(renamed.repos.length, 1);
    assert.equal(renamed.repos[0].slug, "Acme/Alpha-Renamed");
    assert.equal(renamed.repos[0].path, repoA);

    // A git repo without APM config is not registered.
    const plain = makeRepo(path.join(tmp, "plain"), { remote: "https://github.com/Acme/Plain.git", config: null });
    assert.equal(registerRepo(plain, { env }), null);
    assert.equal(tryRegisterRepo(path.join(tmp, "does-not-exist"), { env }), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: scan discovery, de-duplication by slug and non-fatal skipped entries", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-scan-"));
  const xdg = path.join(tmp, "xdg");
  const env = { XDG_CONFIG_HOME: xdg };
  try {
    const root1 = path.join(tmp, "src");
    const root2 = path.join(tmp, "more");

    const regAndScanned = makeRepo(path.join(root1, "alpha"), { remote: "https://github.com/Acme/Alpha.git", config: "example" });
    const scannedPersonal = makeRepo(path.join(root1, "nested", "beta"), { remote: "https://github.com/Acme/Beta.git", config: "personal" });
    const duplicateSlug = makeRepo(path.join(root2, "beta-clone"), { remote: "https://github.com/acme/beta.git", config: "example" });
    const scannedRoot2 = makeRepo(path.join(root2, "gamma"), { remote: "https://github.com/Acme/Gamma.git", config: "example" });
    // Non-APM git repo: ignored cleanly.
    makeRepo(path.join(root1, "plain"), { remote: "https://github.com/Acme/Plain.git", config: null });
    // Non-git folder with .github/apm.yml: reported in skipped, not fatal.
    const nonGit = path.join(root1, "not-a-repo");
    fs.mkdirSync(path.join(nonGit, ".github"), { recursive: true });
    fs.writeFileSync(path.join(nonGit, ".github", "apm.yml"), "maintainers: [alice]\n");

    // Register alpha so it appears from registry, not scan, even when root1 is scanned.
    registerRepo(regAndScanned, { env, now: new Date("2026-12-06T03:00:00.000Z") });

    const beforeStatus = execFileSync("git", ["status", "--porcelain"], { cwd: scannedPersonal, encoding: "utf8" });
    const result = discoverRepos({ scanDirs: [root1, root2, path.join(tmp, "missing-root")], env });

    assert.deepEqual(
      result.repos.map(({ slug, path: p, source }) => ({ slug, path: p, source })),
      [
        { slug: "Acme/Alpha", path: regAndScanned, source: "registry" },
        { slug: "Acme/Beta", path: scannedPersonal, source: "scan" },
        { slug: "Acme/Gamma", path: scannedRoot2, source: "scan" },
      ],
    );
    // Duplicate slug (beta-clone) was de-duplicated out.
    assert.ok(!result.repos.some((r) => r.path === duplicateSlug));
    // Non-git folder and missing scan root were reported and skipped.
    assert.ok(result.skipped.some((s) => s.path === fs.realpathSync(nonGit) && s.source === "scan" && /not a git checkout/.test(s.reason)));
    assert.ok(result.skipped.some((s) => s.source === "scan" && /scan directory not found/.test(s.reason)));
    // Discovered repo was never modified.
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: scannedPersonal, encoding: "utf8" }), beforeStatus);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: moved or deleted checkout is reported and skipped, not an error", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-moved-"));
  const xdg = path.join(tmp, "xdg");
  const env = { XDG_CONFIG_HOME: xdg };
  try {
    const oldLoc = makeRepo(path.join(tmp, "old-loc"), { remote: "https://github.com/Acme/Moved.git" });
    const deleted = makeRepo(path.join(tmp, "deleted"), { remote: "https://github.com/Acme/Deleted.git" });
    const unconfigured = makeRepo(path.join(tmp, "unconfigured"), { remote: "https://github.com/Acme/NoCfg.git" });
    const alive = makeRepo(path.join(tmp, "alive"), { remote: "https://github.com/Acme/Alive.git" });

    registerRepo(oldLoc, { env });
    registerRepo(deleted, { env });
    registerRepo(unconfigured, { env });
    registerRepo(alive, { env });

    // Move oldLoc to a new folder under scanRoot; delete deleted; strip config from unconfigured.
    const scanRoot = path.join(tmp, "new-home");
    fs.mkdirSync(scanRoot, { recursive: true });
    const newLoc = path.join(scanRoot, "moved-repo");
    fs.renameSync(oldLoc, newLoc);
    fs.rmSync(deleted, { recursive: true, force: true });
    fs.rmSync(path.join(unconfigured, ".github"), { recursive: true, force: true });

    const result = discoverRepos({ scanDirs: [scanRoot], env });
    assert.deepEqual(
      result.repos.map(({ slug, path: p, source }) => ({ slug, path: p, source })),
      [
        { slug: "Acme/Alive", path: alive, source: "registry" },
        { slug: "Acme/Moved", path: fs.realpathSync(newLoc), source: "scan" },
      ],
    );
    assert.equal(result.skipped.length, 3);
    assert.ok(result.skipped.some((s) => s.slug === "Acme/Moved" && s.source === "registry" && /checkout not found/.test(s.reason)));
    assert.ok(result.skipped.some((s) => s.slug === "Acme/Deleted" && s.source === "registry" && /checkout not found/.test(s.reason)));
    assert.ok(result.skipped.some((s) => s.slug === "Acme/NoCfg" && s.source === "registry" && /no APM config/.test(s.reason)));

    const text = formatRepos(result);
    assert.match(text, /Acme\/Alive\s+.*registry/);
    assert.match(text, /Acme\/Moved\s+.*scan/);
    assert.match(text, /skipped:/);
    assert.match(text, /Acme\/Deleted/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: corrupt registry JSON is reported in skipped without crashing scan", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-corrupt-"));
  const xdg = path.join(tmp, "xdg");
  const env = { XDG_CONFIG_HOME: xdg };
  try {
    const file = registryPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{not valid json");
    makeRepo(path.join(tmp, "work", "r1"), { remote: "https://github.com/Acme/R1.git" });

    assert.throws(() => readRegistry({ env }), /expected valid JSON/);
    const result = discoverRepos({ scanDirs: [path.join(tmp, "work")], env });
    assert.equal(result.repos.length, 1);
    assert.equal(result.repos[0].slug, "Acme/R1");
    assert.ok(result.skipped.some((s) => s.source === "registry" && /expected valid JSON/.test(s.reason)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli: init registers repo, config refreshes lastSeen, and repos works outside any git repo", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-cli-"));
  const xdg = path.join(tmp, "xdg");
  const env = { XDG_CONFIG_HOME: xdg };
  try {
    const repo = makeRepo(path.join(tmp, "repo-init"), { remote: "https://github.com/Acme/InitRepo.git", config: null });
    const init = runCli(repo, env, "init", "--maintainer", "alice");
    assert.equal(init.status, 0, init.stderr);

    const afterInit = readRegistry({ env });
    assert.equal(afterInit.repos.length, 1);
    assert.equal(afterInit.repos[0].slug, "Acme/InitRepo");
    assert.equal(afterInit.repos[0].path, repo);

    // Wind lastSeen back and verify `apm-flow config` refreshes it on use.
    writeRegistry({ version: 1, repos: [{ slug: "Acme/InitRepo", path: repo, lastSeen: "2020-01-01T00:00:00.000Z" }] }, { env });
    const cfg = runCli(repo, env, "config");
    assert.equal(cfg.status, 0, cfg.stderr);
    const afterCfg = readRegistry({ env });
    assert.notEqual(afterCfg.repos[0].lastSeen, "2020-01-01T00:00:00.000Z");

    // Add a second unregistered repo in a scan dir and run `apm-flow repos` from a non-git dir.
    const scanDir = path.join(tmp, "scan-dir");
    const extra = makeRepo(path.join(scanDir, "extra"), { remote: "https://github.com/Acme/Extra.git" });
    const outside = path.join(tmp, "outside");
    fs.mkdirSync(outside, { recursive: true });

    const listJson = runCli(outside, env, "repos", "list", "--json", "--scan", scanDir);
    assert.equal(listJson.status, 0, listJson.stderr);
    const parsed = JSON.parse(listJson.stdout);
    assert.deepEqual(
      parsed.repos.map(({ slug, path: p, source }) => ({ slug, path: p, source })),
      [
        { slug: "Acme/Extra", path: extra, source: "scan" },
        { slug: "Acme/InitRepo", path: repo, source: "registry" },
      ],
    );
    assert.deepEqual(parsed.skipped, []);

    const listText = runCli(outside, env, "repos", "--scan", scanDir);
    assert.equal(listText.status, 0, listText.stderr);
    assert.match(listText.stdout, /Acme\/InitRepo\s+.*registry/);
    assert.match(listText.stdout, /Acme\/Extra\s+.*scan/);

    // Unknown subcommand exits 2.
    const bad = runCli(outside, env, "repos", "bogus");
    assert.equal(bad.status, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: scanRepos ignores non-existent dirs and respects maxDepth", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-depth-"));
  try {
    const deep = makeRepo(path.join(tmp, "a", "b", "c", "deep-repo"), { remote: "https://github.com/Acme/Deep.git" });
    const shallow = scanRepos([tmp], { maxDepth: 2 });
    assert.equal(shallow.repos.length, 0, JSON.stringify(shallow.skipped));
    const deeper = scanRepos([tmp], { maxDepth: 5 });
    assert.equal(deeper.repos.length, 1, JSON.stringify(deeper.skipped));
    assert.equal(deeper.repos[0].path, deep);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: a checkout where git cannot run is skipped with its own reason", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-nogit-"));
  const savedPath = process.env.PATH;
  try {
    const repo = makeRepo(path.join(tmp, "repo"), { remote: "https://github.com/Acme/NoGit.git" });
    process.env.PATH = path.join(tmp, "empty-bin");
    const scan = scanRepos([tmp], { maxDepth: 3 });
    assert.equal(scan.repos.length, 0);
    const entry = scan.skipped.find((s) => s.path === repo);
    assert.match(entry?.reason ?? "", /git could not run \(ENOENT\)/, JSON.stringify(scan.skipped));
  } finally {
    process.env.PATH = savedPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: corrupt .git file is skipped cleanly without stderr noise", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-badgit-"));
  const xdg = path.join(tmp, "xdg");
  try {
    const broken = path.join(tmp, "scan", "broken");
    fs.mkdirSync(path.join(broken, ".github"), { recursive: true });
    fs.writeFileSync(path.join(broken, ".github", "apm.yml"), "maintainers: [alice]\n");
    fs.writeFileSync(path.join(broken, ".git"), "gitdir: /nonexistent/worktree\n");
    const r = runCli(tmp, { XDG_CONFIG_HOME: xdg }, "repos", "--json", "--scan", path.join(tmp, "scan"));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    const parsed = JSON.parse(r.stdout);
    assert.equal(parsed.repos.length, 0);
    assert.ok(parsed.skipped.some((s) => s.path === fs.realpathSync(broken) && /not a git checkout/.test(s.reason)));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: empty --scan path, relative registry path, unsupported version and ambient GIT_DIR are handled safely", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-edge-"));
  const xdg = path.join(tmp, "xdg");
  const env = { XDG_CONFIG_HOME: xdg };
  try {
    // Empty scan path is skipped rather than scanning process.cwd().
    const emptyScan = scanRepos([""]);
    assert.equal(emptyScan.repos.length, 0);
    assert.ok(emptyScan.skipped.some((s) => /empty scan path/.test(s.reason)));

    // Relative path in registry is rejected as skipped.
    writeRegistry({ version: 1, repos: [{ slug: "Acme/Rel", path: ".", lastSeen: null }] }, { env });
    const rel = discoverRepos({ env });
    assert.equal(rel.repos.length, 0);
    assert.ok(rel.skipped.some((s) => s.slug === "Acme/Rel" && /path must be absolute/.test(s.reason)));

    // Unsupported registry version is rejected cleanly.
    const file = registryPath(env);
    fs.writeFileSync(file, JSON.stringify({ version: 2, repos: [] }));
    assert.throws(() => readRegistry({ env }), /unsupported registry version/);

    // Ambient GIT_DIR does not poison checkout inspection.
    const repoA = makeRepo(path.join(tmp, "a"), { remote: "https://github.com/Acme/A.git" });
    const repoB = makeRepo(path.join(tmp, "b"), { remote: "https://github.com/Acme/B.git" });
    fs.writeFileSync(file, JSON.stringify({ version: 1, repos: [] }));
    const prevGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(repoA, ".git");
    try {
      const entry = registerRepo(repoB, { env });
      assert.equal(entry.slug, "Acme/B");
      assert.equal(entry.path, repoB);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: concurrent registerRepo calls preserve all entries under the registry lock", async () => {
  const { spawn } = await import("node:child_process");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-lock-"));
  const xdg = path.join(tmp, "xdg");
  try {
    const repoA = makeRepo(path.join(tmp, "a"), { remote: "https://github.com/Acme/ConcA.git" });
    const repoB = makeRepo(path.join(tmp, "b"), { remote: "https://github.com/Acme/ConcB.git" });
    const runAsync = (cwd) =>
      new Promise((resolve, reject) => {
        // Two processes register at once (in v2 a repo-scoped command needs a local profile first, so call it directly).
        const mod = new URL("../workflow/lib/repos.mjs", import.meta.url).href;
        const p = spawn(process.execPath, ["--input-type=module", "-e", `const r = await import(${JSON.stringify(mod)}); if (!r.registerRepo(process.cwd())) process.exit(1);`], { cwd, env: { ...process.env, XDG_CONFIG_HOME: xdg, APM_CONFIG_HOME: path.join(xdg, "apm") } });
        p.on("error", reject);
        p.on("exit", (code) => resolve(code));
      });
    const codes = await Promise.all([runAsync(repoA), runAsync(repoB)]);
    assert.deepEqual(codes, [0, 0]);
    const reg = readRegistry({ env: { XDG_CONFIG_HOME: xdg } });
    assert.deepEqual(
      reg.repos.map((r) => r.slug),
      ["Acme/ConcA", "Acme/ConcB"],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: registry lock keeps 0o600 mode and treats fresh legacy PID-only lock as busy", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-pid-"));
  const target = path.join(tmp, "cfg", "repositories.json");
  const lock = `${target}.lock`;
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(lock, `${process.pid}\n`, { mode: 0o600 });
    assert.throws(() => withRegistryLock(target, () => "ran", { timeoutMs: 20, waitMs: 5 }), /timed out waiting for registry lock/);
    assert.equal(fs.readFileSync(lock, "utf8"), `${process.pid}\n`);

    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const mode = withRegistryLock(target, () => fs.statSync(lock).mode & 0o777);
    assert.equal(mode, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: two concurrent reclaims of a stale registry lock produce one holder", async () => {
  const { spawn } = await import("node:child_process");
  const { sleepSync } = await import("../workflow/lib/mutex.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-race-"));
  const target = path.join(tmp, "cfg", "repositories.json");
  const lock = `${target}.lock`;
  const go = path.join(tmp, "go");
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(lock, "99999\n", { mode: 0o600 });
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const reposUrl = new URL("../workflow/lib/repos.mjs", import.meta.url).href;
    const mutexUrl = new URL("../workflow/lib/mutex.mjs", import.meta.url).href;
    const worker = () =>
      new Promise((resolve, reject) => {
        const code = `
          import fs from "node:fs";
          const { withRegistryLock } = await import(${JSON.stringify(reposUrl)});
          const { sleepSync } = await import(${JSON.stringify(mutexUrl)});
          while (!fs.existsSync(${JSON.stringify(go)})) sleepSync(1);
          try {
            withRegistryLock(${JSON.stringify(target)}, () => { sleepSync(1000); }, { timeoutMs: 0, staleMs: 5000 });
            process.stdout.write("won");
          } catch (e) {
            if (/timed out waiting for registry lock/.test(e.message)) process.stdout.write("busy");
            else throw e;
          }
        `;
        const p = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        let err = "";
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("exit", (c) => (c === 0 ? resolve(out) : reject(new Error(err || `exit ${c}`))));
      });
    const p1 = worker();
    const p2 = worker();
    sleepSync(50);
    fs.writeFileSync(go, "go");
    const results = await Promise.all([p1, p2]);
    assert.deepEqual(results.sort(), ["busy", "won"]);
    assert.deepEqual(fs.readdirSync(path.dirname(target)), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: a registry lock holder outliving staleMs does not delete the new holder's lock on release", async () => {
  const { spawn } = await import("node:child_process");
  const { sleepSync } = await import("../workflow/lib/mutex.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-outlive-"));
  const target = path.join(tmp, "cfg", "repositories.json");
  const lock = `${target}.lock`;
  const bAcquired = path.join(tmp, "b-acquired");
  const aReleased = path.join(tmp, "a-released");
  const reposUrl = new URL("../workflow/lib/repos.mjs", import.meta.url).href;
  const mutexUrl = new URL("../workflow/lib/mutex.mjs", import.meta.url).href;
  try {
    const childDone = new Promise((resolve, reject) => {
      const code = `
        import fs from "node:fs";
        const { withRegistryLock } = await import(${JSON.stringify(reposUrl)});
        const { sleepSync } = await import(${JSON.stringify(mutexUrl)});
        const lock = ${JSON.stringify(lock)};
        while (!fs.existsSync(lock)) sleepSync(5);
        sleepSync(80);
        withRegistryLock(${JSON.stringify(target)}, () => {
          const mine = fs.readFileSync(lock, "utf8");
          fs.writeFileSync(${JSON.stringify(bAcquired)}, mine);
          while (!fs.existsSync(${JSON.stringify(aReleased)})) sleepSync(5);
          const stillThere = fs.existsSync(lock) ? fs.readFileSync(lock, "utf8") : null;
          if (stillThere !== mine) {
            process.stderr.write("lock was deleted or changed by old holder: " + JSON.stringify(stillThere));
            process.exit(2);
          }
        }, { timeoutMs: 0, staleMs: 50 });
      `;
      const p = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(err || `exit ${c}`))));
    });
    withRegistryLock(target, () => {
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(bAcquired)) {
        if (Date.now() > deadline) throw new Error("timed out waiting for second holder to reclaim stale lock");
        sleepSync(5);
      }
    }, { timeoutMs: 0, staleMs: 50 });
    fs.writeFileSync(aReleased, "done");
    await childDone;
    assert.deepEqual(fs.readdirSync(path.dirname(target)), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos prune: removes only entries whose path is missing; dry run writes nothing; the CLI prints and --json parses (#1963)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-prune-"));
  const env = { XDG_CONFIG_HOME: path.join(tmp, "xdg") };
  try {
    const real = makeRepo(path.join(tmp, "real"), { remote: "https://github.com/Acme/Real.git" });
    const bare = makeRepo(path.join(tmp, "bare"), { config: null });
    const plain = path.join(tmp, "plain");
    fs.mkdirSync(plain);
    const gone = path.join(tmp, "gone");
    const entry = (slug, p) => ({ slug, path: p, lastSeen: "2026-12-06T01:00:00.000Z" });
    const start = [entry("Acme/Real", real), entry("local/bare", bare), entry("local/plain", plain), entry("local/gone", gone)];
    const file = registryPath(env);
    writeRegistry({ version: 1, repos: start }, { env });
    const before = fs.readFileSync(file, "utf8");

    const dry = pruneRegistry({ env, dryRun: true });
    assert.deepEqual(dry.removed.map((r) => r.slug), ["local/gone"]);
    assert.equal(dry.kept, 3);
    assert.equal(fs.readFileSync(file, "utf8"), before, "a dry run writes nothing");
    assert.match(formatPrune(dry), /would remove {2}local\/gone/);

    const cliDry = runCli(tmp, env, "repos", "prune", "--dry-run");
    assert.equal(cliDry.status, 0, cliDry.stderr);
    assert.match(cliDry.stdout, /would remove {2}local\/gone/);
    assert.equal(fs.readFileSync(file, "utf8"), before, "a CLI dry run writes nothing");
    assert.notEqual(runCli(tmp, env, "repos", "prune", "--scan", tmp).status, 0, "prune takes no --scan");

    assert.notEqual(runCli(tmp, env, "repos", "--foo", "bar", "prune").status, 0);
    assert.equal(fs.readFileSync(file, "utf8"), before);
    const cli = runCli(tmp, env, "repos", "--json", "prune");
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout).removed.map((r) => r.slug), ["local/gone"]);
    // The unconfigured checkout, the non-git folder and the real checkout stay.
    assert.deepEqual(readRegistry({ env }).repos.map((r) => r.slug), ["Acme/Real", "local/bare", "local/plain"]);
    assert.deepEqual(pruneRegistry({ env }), { removed: [], kept: 3, dryRun: false });
    assert.match(formatPrune({ removed: [], kept: 3, dryRun: false }), /^0 removed, 3 kept$/);
    const bad = runCli(tmp, env, "repos", "prune", "extra");
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /repos prune \[--dry-run\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos prune: a missing registry is not an error and creates no file", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-prune-none-"));
  const env = { XDG_CONFIG_HOME: path.join(tmp, "xdg") };
  try {
    assert.deepEqual(pruneRegistry({ env }), { removed: [], kept: 0, dryRun: false });
    assert.ok(!fs.existsSync(path.dirname(registryPath(env))));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repos: writeRegistry guard blocks writes outside APM_TEST_TMP under NODE_TEST_CONTEXT (#2661)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-guard-"));
  const reposUrl = new URL("../workflow/lib/repos.mjs", import.meta.url).href;
  const runChild = (script, extraEnv, unsetKeys = []) => {
    const env = { ...process.env, ...extraEnv };
    for (const k of unsetKeys) delete env[k];
    return spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env });
  };
  try {
    const repo = makeRepo(path.join(tmp, "repo"), { remote: "https://github.com/acme/widgets.git" });
    const allowedRoot = path.join(tmp, "allowed");
    fs.mkdirSync(allowedRoot, { recursive: true });
    const allowedLink = path.join(tmp, "allowed-link");
    fs.symlinkSync(allowedRoot, allowedLink);

    // 1. NODE_TEST_CONTEXT set, APM_TEST_TMP unset: writeRegistry, registerRepo and pruneRegistry refuse.
    const cfgUnset = path.join(tmp, "cfg-unset");
    const rUnset = runChild(
      `
      import assert from "node:assert/strict";
      const { writeRegistry, registerRepo } = await import(${JSON.stringify(reposUrl)});
      assert.throws(() => writeRegistry({ version: 1, repos: [] }), /refused to write registry under NODE_TEST_CONTEXT/);
      assert.throws(() => registerRepo(${JSON.stringify(repo)}), /refused to write registry under NODE_TEST_CONTEXT/);
      `,
      { NODE_TEST_CONTEXT: "child-v8", APM_CONFIG_HOME: cfgUnset },
      ["APM_TEST_TMP"],
    );
    assert.equal(rUnset.status, 0, rUnset.stderr);
    assert.ok(!fs.existsSync(path.join(cfgUnset, "repositories.json")), "no registry file should be created when APM_TEST_TMP is unset");

    // Also verify pruneRegistry refuses to mutate an existing registry when APM_TEST_TMP is unset.
    const cfgPrune = path.join(tmp, "cfg-prune");
    const pruneFile = writeRegistry({ version: 1, repos: [{ slug: "acme/gone", path: path.join(tmp, "gone"), lastSeen: "2026-12-06T00:00:00.000Z" }] }, { env: { APM_CONFIG_HOME: cfgPrune } });
    const beforePrune = fs.readFileSync(pruneFile, "utf8");
    const rPrune = runChild(
      `
      import assert from "node:assert/strict";
      const { pruneRegistry } = await import(${JSON.stringify(reposUrl)});
      assert.throws(() => pruneRegistry(), /refused to write registry under NODE_TEST_CONTEXT/);
      `,
      { NODE_TEST_CONTEXT: "child-v8", APM_CONFIG_HOME: cfgPrune },
      ["APM_TEST_TMP"],
    );
    assert.equal(rPrune.status, 0, rPrune.stderr);
    assert.equal(fs.readFileSync(pruneFile, "utf8"), beforePrune, "pruneRegistry must leave the registry untouched when refused");

    // 2. NODE_TEST_CONTEXT set, target outside APM_TEST_TMP: refused.
    const cfgOutside = path.join(tmp, "cfg-outside");
    const rOutside = runChild(
      `
      import assert from "node:assert/strict";
      const { writeRegistry, registerRepo } = await import(${JSON.stringify(reposUrl)});
      assert.throws(() => writeRegistry({ version: 1, repos: [] }), /refused to write registry under NODE_TEST_CONTEXT/);
      assert.throws(() => registerRepo(${JSON.stringify(repo)}), /refused to write registry under NODE_TEST_CONTEXT/);
      `,
      { NODE_TEST_CONTEXT: "child-v8", APM_TEST_TMP: allowedRoot, APM_CONFIG_HOME: cfgOutside },
    );
    assert.equal(rOutside.status, 0, rOutside.stderr);
    assert.ok(!fs.existsSync(path.join(cfgOutside, "repositories.json")), "no registry file should be created outside APM_TEST_TMP");

    // 3. NODE_TEST_CONTEXT set, target inside APM_TEST_TMP (including through a symlinked root): allowed.
    const cfgInside = path.join(allowedLink, "cfg-inside");
    const rInside = runChild(
      `
      import assert from "node:assert/strict";
      const { writeRegistry, registerRepo, readRegistry } = await import(${JSON.stringify(reposUrl)});
      writeRegistry({ version: 1, repos: [] });
      const entry = registerRepo(${JSON.stringify(repo)});
      assert.equal(entry.slug, "acme/widgets");
      assert.equal(readRegistry().repos.length, 1);
      `,
      { NODE_TEST_CONTEXT: "child-v8", APM_TEST_TMP: allowedRoot, APM_CONFIG_HOME: cfgInside },
    );
    assert.equal(rInside.status, 0, rInside.stderr);
    assert.ok(fs.existsSync(path.join(allowedRoot, "cfg-inside", "repositories.json")));

    // 4. NODE_TEST_CONTEXT unset: no guard applies.
    const cfgNoCtx = path.join(tmp, "cfg-no-ctx");
    const rNoCtx = runChild(
      `
      import assert from "node:assert/strict";
      const { writeRegistry, registerRepo, readRegistry } = await import(${JSON.stringify(reposUrl)});
      writeRegistry({ version: 1, repos: [] });
      const entry = registerRepo(${JSON.stringify(repo)});
      assert.equal(entry.slug, "acme/widgets");
      assert.equal(readRegistry().repos.length, 1);
      `,
      { APM_CONFIG_HOME: cfgNoCtx },
      ["NODE_TEST_CONTEXT", "APM_TEST_TMP"],
    );
    assert.equal(rNoCtx.status, 0, rNoCtx.stderr);
    assert.ok(fs.existsSync(path.join(cfgNoCtx, "repositories.json")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli: apm-flow stats under NODE_TEST_CONTEXT without APM_TEST_TMP exits 0 and writes no registry (#2661)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "apm-repos-stats-guard-"));
  try {
    const repo = makeRepo(path.join(tmp, "repo"), { remote: "https://github.com/acme/widgets.git", config: null });
    fs.mkdirSync(path.join(repo, ".github", "apm"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".github", "apm", "config.yml"), TEMPLATE.replace("[octocat]", "[alice]"));
    const fakeHome = path.join(tmp, "home");
    const fakeCfg = path.join(tmp, "cfg");
    const fakeState = path.join(tmp, "state");
    fs.mkdirSync(fakeHome, { recursive: true });
    const childEnv = { ...process.env, HOME: fakeHome, APM_CONFIG_HOME: fakeCfg, XDG_STATE_HOME: fakeState, NODE_TEST_CONTEXT: "child-v8" };
    delete childEnv.APM_TEST_TMP;
    useLocalProfile(repo, { env: childEnv });

    const r = spawnSync(process.execPath, [CLI, "stats", "--since", "1d", "--json"], { cwd: repo, encoding: "utf8", env: childEnv });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(JSON.parse(r.stdout), "stats should return valid JSON");
    assert.ok(!fs.existsSync(path.join(fakeCfg, "repositories.json")), "stats must not create repositories.json in APM_CONFIG_HOME");
    assert.ok(!fs.existsSync(path.join(fakeHome, ".config", "apm", "repositories.json")), "stats must not create repositories.json in HOME");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
