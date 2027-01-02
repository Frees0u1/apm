// The container runner of `apm-flow test`. No test starts a container runtime or opens a socket: every
// test injects a fake runtime, or a fake process layer under the Docker CLI wrapper.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ignore } from "../shared/ignore.mjs";
import { neverFollow } from "../workflow/lib/broker-vars.mjs";
import {
  containerEnv, containerScript, defaultDockerfile, ENV_ALLOW, imageSpec, makeDockerRuntime, nodeMajor, prepareContainer, runArgs,
} from "../workflow/lib/test-container.mjs";
import { acquireSlot, containerSettings, recordChild, runTest } from "../workflow/lib/test-slot.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "apm-ctr-")));
const quote = (s) => `'${s}'`;
const sink = () => {
  const lines = [];
  return { lines, write: (t) => lines.push(t), isTTY: false };
};

// A child that ends on the next tick with a code or a signal, like the client of `docker run`.
const endingChild = (code, signal = null) => {
  const e = new EventEmitter();
  e.exitCode = null;
  e.signalCode = null;
  setImmediate(() => {
    e.exitCode = code;
    e.emit("exit", code, signal);
  });
  return e;
};

function fakeRuntime(over = {}) {
  const calls = [];
  const note = (kind, arg) => calls.push({ kind, arg });
  return {
    calls,
    probe: async (o) => (note("probe", o), over.probe ?? { ok: true }),
    list: async (p) => (note("list", p), over.list ?? []),
    rm: async (n) => note("rm", n),
    build: async (o) => (note("build", o), over.build ?? { ok: true }),
    run: ({ args }) => (note("run", args), over.run ? over.run(args) : endingChild(0)),
    stop: (n) => note("stop", n),
    started: async (n) => (note("started", n), over.started ?? true),
    cp: async (o) => note("cp", o),
  };
}
const kinds = (rt, kind) => rt.calls.filter((c) => c.kind === kind).map((c) => c.arg);

const NO_DIRS = { gitdir: "", gitcommon: "" };
const HEAD = "0123456789abcdef0123456789abcdef01234567";

test("containerEnv: only the allowlist passes, and a name that neverFollow matches never does", () => {
  const env = { CI: "true", FORCE_COLOR: "1", NO_COLOR: "1", GH_TOKEN: "t", GITHUB_TOKEN: "t", PATH: "/bin", HOME: "/h", NODE_OPTIONS: "--x", npm_config_registry: "r", ANTHROPIC_API_KEY: "k" };
  assert.deepEqual(containerEnv(env), { CI: "true", FORCE_COLOR: "1", NO_COLOR: "1" });
  assert.deepEqual(containerEnv({}), {});
  assert.deepEqual(ENV_ALLOW.filter((n) => neverFollow(n)), [], "no allowlisted name is a neverFollow name");
});

test("nodeMajor and imageSpec: the major comes from engines.node, a configured image is used as given, the tag is a hash of the Dockerfile", () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ engines: { node: ">=22.6 <25" } }));
  assert.equal(nodeMajor(root), "22");
  const a = imageSpec(root, {});
  assert.match(a.dockerfile, /^FROM node:22$/m);
  assert.match(a.dockerfile, /git python3/, "the default image has git and python3");
  assert.match(a.dockerfile, /^USER 1000:1000$/m, "and runs as a user that is not root");
  assert.match(a.tag, /^apm-test:[0-9a-f]{12}$/);
  assert.equal(imageSpec(root, {}).tag, a.tag, "the same text gives the same tag");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ engines: { node: "20.x" } }));
  assert.notEqual(imageSpec(root, {}).tag, a.tag);
  assert.equal(defaultDockerfile("20"), imageSpec(root, {}).dockerfile);
  assert.equal(nodeMajor(tmp()), process.versions.node.split(".")[0], "no package.json: the running Node");
  assert.deepEqual(imageSpec(root, { image: "my/image:1" }), { image: "my/image:1" });
  fs.mkdirSync(path.join(root, "ci"));
  fs.writeFileSync(path.join(root, "ci", "Dockerfile"), "FROM scratch\n");
  assert.equal(imageSpec(root, { dockerfile: "ci/Dockerfile" }).dockerfile, "FROM scratch\n");
  assert.throws(() => imageSpec(root, { dockerfile: "../Dockerfile" }), /safe repository path/);
});

test("imageSpec: a Dockerfile that is a link, a device or outside the checkout is refused, and the run gets a reason", async () => {
  const root = tmp();
  const outside = tmp();
  fs.writeFileSync(path.join(outside, "secret"), "token\n");
  fs.symlinkSync(path.join(outside, "secret"), path.join(root, "Dockerfile.link"));
  fs.symlinkSync("/dev/zero", path.join(root, "Dockerfile.zero"));
  fs.symlinkSync(outside, path.join(root, "dirlink"));
  fs.writeFileSync(path.join(outside, "Dockerfile"), "FROM scratch\n");
  for (const df of ["Dockerfile.link", "Dockerfile.zero", "dirlink/Dockerfile", "missing"]) {
    assert.throws(() => imageSpec(root, { dockerfile: df }), Error, df);
    const rt = fakeRuntime();
    const r = await prepareContainer({ command: "x", cwd: root, cfg: { dockerfile: df }, env: {}, runtime: rt, dirs: NO_DIRS });
    assert.equal(r.ok, false, df);
    assert.deepEqual(kinds(rt, "build"), [], `${df}: nothing reaches docker build`);
    assert.equal(JSON.stringify(r).includes("token"), false);
  }
});

test("Go root with a nested npm project needs an explicit image before probing", async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "go.mod"), "");
  fs.mkdirSync(path.join(root, "web"));
  fs.writeFileSync(path.join(root, "web/package.json"), "{}");
  const runtime = fakeRuntime();
  const result = await prepareContainer({ command: "go test", cwd: root, runtime, dirs: NO_DIRS });
  assert.match(result.reason, /testContainer.image/);
  assert.deepEqual(runtime.calls, []);
  assert.equal(containerSettings({ testContainer: { image: "go" } }, root).setup, "");
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  assert.equal(containerSettings({ testContainer: {} }, root).setup, "npm ci");
});

test("containerSettings: an empty commands.setup of the resolved config gives npm ci; testContainer.setup and commands.setup win in that order", () => {
  assert.deepEqual(containerSettings({ commands: { setup: "" } }), { runner: "host", container: {}, setup: "npm ci" });
  assert.equal(containerSettings({ commands: { setup: "make deps" } }).setup, "make deps");
  assert.equal(containerSettings({ commands: { setup: "make deps" }, testContainer: { setup: "pnpm i" } }).setup, "pnpm i");
  assert.equal(containerSettings({ commands: { setup: "" }, testContainer: { setup: "" } }).setup, "npm ci");
});

test("containerSettings: only the repository key testContainer selects the container runner; the removed machine key has no effect (#2375)", () => {
  assert.equal(containerSettings({ commands: {}, testContainer: {} }).runner, "container", "an empty mapping is enough");
  assert.equal(containerSettings({ commands: {}, testContainer: { image: "node:22" } }).runner, "container");
  assert.equal(containerSettings({ commands: {} }).runner, "host", "no key gives the host");
  assert.equal(containerSettings({ commands: {}, engine: { hostLoad: { testRunner: "container" } } }).runner, "host", "the removed machine key is ignored");
});

test("containerScript: copies without node_modules and .apm, then runs setup, then the command; a linked worktree gets a repository of its own", () => {
  const plain = containerScript({ command: "npm test", setup: "npm ci", dirs: NO_DIRS });
  assert.match(plain, /--exclude=node_modules --exclude=\.apm/);
  assert.ok(plain.indexOf("npm ci") < plain.indexOf("npm test"), "setup first");
  assert.doesNotMatch(plain, /alternates/);
  const linked = containerScript({ command: "npm test", setup: "", dirs: { gitdir: "/p/.git/worktrees/w", gitcommon: "/p/.git" }, head: HEAD });
  assert.match(linked, /\[ -f \.git \]/);
  assert.match(linked, /'\/p\/\.git\/objects' > \.git\/objects\/info\/alternates/);
  assert.match(linked, new RegExp(`git update-ref HEAD '${HEAD}'`), "HEAD comes from the host");
  assert.doesNotMatch(linked, /--git-dir/, "no git command in the container reads a host git dir");
  assert.equal(linked.includes("/p/.git/worktrees"), false, "no path under the worktree git dir");
  assert.match(linked, /echo 'test-slot: cannot make the copy of the linked worktree a git repository \(alternates \/p\/\.git\/objects\)[^']*user 1000 must read it' >&2\n\s+exit 1/);
  assert.throws(() => containerScript({ command: "x", setup: "", dirs: { gitdir: "/g", gitcommon: "/c" }, head: "$(id)" }), /hex object id/);
  assert.ok(containerScript({ command: "x", setup: "", dirs: NO_DIRS }).endsWith("set +e\nx\nexit $?"), "the exit code of the command is the exit code of the run");
});

test("prepareContainer: a linked worktree whose HEAD is no hex id gets a reason (host fallback), a valid head reaches the script", async () => {
  const root = tmp();
  const dirs = { gitdir: "/p/.git/worktrees/w", gitcommon: "/p/.git" };
  for (const head of ["", "HEAD", "abc; rm -rf /", HEAD.slice(1)]) {
    const rt = fakeRuntime();
    const r = await prepareContainer({ command: "x", cwd: root, cfg: { image: "i" }, env: {}, runtime: rt, dirs, head });
    assert.equal(r.ok, false, head);
    assert.match(r.reason, /HEAD/);
    assert.deepEqual(kinds(rt, "run"), []);
  }
  const rt = fakeRuntime();
  const ok = await prepareContainer({ command: "x", cwd: root, cfg: { image: "i" }, env: {}, runtime: rt, dirs, head: HEAD });
  assert.equal(ok.ok, true);
  ok.start();
  assert.match(kinds(rt, "run")[0].at(-1), new RegExp(`update-ref HEAD '${HEAD}'`));
});

test("runArgs: the checkout and the git objects mount read-only, the cache is a named volume, the user is not root", () => {
  const args = runArgs({ name: "apm-test-1", image: "img", cwd: "/w/repo", dirs: { gitdir: "/p/.git/worktrees/w", gitcommon: "/p/.git" }, env: { CI: "true" }, script: "S" });
  const mounts = args.filter((_, i) => args[i - 1] === "--mount");
  assert.deepEqual(mounts, [
    "type=bind,src=/w/repo,dst=/src,readonly",
    "type=bind,src=/p/.git/objects,dst=/p/.git/objects,readonly",
    "type=volume,src=apm-test-cache,dst=/apm-cache",
  ]);
  assert.deepEqual(args.slice(args.indexOf("--user"), args.indexOf("--user") + 2), ["--user", "1000:1000"]);
  assert.deepEqual(args.slice(-4), ["img", "sh", "-c", "S"]);
  assert.deepEqual(args.slice(args.indexOf("-e"), args.indexOf("-e") + 2), ["-e", "CI=true"]);
  assert.throws(() => runArgs({ name: "n", image: "i", cwd: "/a,b", env: {}, script: "" }), /comma/);
});

test("prepareContainer: probe, sweep of dead wrappers, image build, run, outputs copied back and the container removed", async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  const rt = fakeRuntime({ list: ["apm-test-111", "apm-test-222", "apm-test-bad"] });
  const box = await prepareContainer({
    command: "npm test", setup: "npm ci", cwd: root, cfg: { outputs: ["coverage", "out/r.xml"] }, env: {}, runtime: rt, pid: 222, dirs: NO_DIRS, alive: (p) => p === 222,
  });
  assert.equal(box.ok, true);
  assert.equal(box.name, "apm-test-222");
  assert.deepEqual(kinds(rt, "rm"), ["apm-test-111", "apm-test-222"], "the container of a dead wrapper and a stale one with this pid go");
  assert.equal(kinds(rt, "build").length, 1);
  assert.equal(kinds(rt, "probe")[0].timeoutMs > 0, true, "the probe has a time limit");
  const child = box.start();
  assert.ok(child);
  await box.finish({ copy: true });
  assert.deepEqual(kinds(rt, "cp").map((c) => [c.from, path.relative(root, c.to)]), [["apm-test-222:/tmp/apm-work/coverage", ""], ["apm-test-222:/tmp/apm-work/out/r.xml", "out"]], "only the outputs paths");
  assert.deepEqual(kinds(rt, "rm").slice(-1), ["apm-test-222"]);
  const rt2 = fakeRuntime();
  const box2 = await prepareContainer({ command: "x", cwd: root, cfg: { outputs: ["coverage"] }, env: {}, runtime: rt2, dirs: NO_DIRS });
  await box2.finish({ copy: false });
  assert.deepEqual(kinds(rt2, "cp"), [], "no copy after a signal");
  assert.equal(kinds(rt2, "rm").length, 1, "but the container goes");
});

test("finish: an output that leaves the checkout through a link is not copied; the other outputs still are", async () => {
  const root = tmp();
  const outside = tmp();
  fs.symlinkSync(outside, path.join(root, "linked"));
  fs.symlinkSync(outside, path.join(root, "dirlink"));
  const rt = fakeRuntime();
  const box = await prepareContainer({ command: "x", cwd: root, cfg: { image: "i", outputs: ["linked", "dirlink/sub/file", "coverage"] }, env: {}, runtime: rt, dirs: NO_DIRS });
  const warned = [];
  await box.finish({ copy: true, warn: (t) => warned.push(t) });
  assert.deepEqual(kinds(rt, "cp").map((c) => c.from), [`${box.name}:/tmp/apm-work/coverage`]);
  assert.equal(warned.length, 2);
  assert.deepEqual(fs.readdirSync(outside), [], "nothing was made outside the checkout");
});

test("prepareContainer: a configured image builds nothing; an unsafe output or a failed build is a reason, not a throw", async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  const rt = fakeRuntime();
  assert.equal((await prepareContainer({ command: "x", cwd: root, cfg: { image: "i" }, env: {}, runtime: rt, dirs: NO_DIRS })).ok, true);
  assert.deepEqual(kinds(rt, "build"), []);
  const bad = await prepareContainer({ command: "x", cwd: root, cfg: { image: "i", outputs: ["../x"] }, env: {}, runtime: fakeRuntime(), dirs: NO_DIRS });
  assert.match(bad.reason, /not a safe repository path/);
  const failed = await prepareContainer({ command: "x", cwd: root, cfg: {}, env: {}, runtime: fakeRuntime({ build: { ok: false, reason: "no network" } }), dirs: NO_DIRS });
  assert.deepEqual([failed.ok, failed.reason], [false, "image build failed (no network)"]);
  const down = await prepareContainer({ command: "x", cwd: root, cfg: {}, env: {}, runtime: fakeRuntime({ probe: { ok: false, reason: "daemon is down" } }), dirs: NO_DIRS });
  assert.match(down.reason, /daemon is down/);
});

test("secrets: no neverFollow name, no GH_TOKEN and no GITHUB_TOKEN reaches the run call or the build call", async () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, "package.json"), "{}");
  const names = ["PATH", "HOME", "NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "GIT_ASKPASS", "GH_TOKEN", "GITHUB_TOKEN", "APM_SECRET", "PASEO_TOKEN", "CLAUDE_KEY", "npm_config_userconfig", "NPM_TOKEN", "TMPDIR", "AWS_SECRET_ACCESS_KEY"];
  const env = { CI: "true", ...Object.fromEntries(names.map((n) => [n, `secret-${n}`])) };
  const rt = fakeRuntime();
  const box = await prepareContainer({ command: "npm test", setup: "npm ci", cwd: root, cfg: {}, env, runtime: rt, dirs: NO_DIRS });
  box.start();
  const everything = JSON.stringify(rt.calls);
  for (const n of names) assert.equal(everything.includes(`secret-${n}`), false, `${n} stays on the host`);
  const [run] = kinds(rt, "run");
  const passed = run.filter((_, i) => run[i - 1] === "-e").map((e) => e.split("=")[0]);
  assert.deepEqual(passed, ["CI"]);
  assert.deepEqual(passed.filter((n) => neverFollow(n)), []);
  assert.deepEqual(Object.keys(kinds(rt, "build")[0]).sort(), ["dockerfile", "signal", "tag"], "the build call has no environment and no build argument");
});

test("makeDockerRuntime: the CLI calls carry no build argument, no host variable and read the Dockerfile from stdin", async () => {
  const calls = [];
  const io = {
    spawnSync: (bin, args, opts) => {
      calls.push({ bin, args, env: opts.env });
      return { status: args[0] === "image" ? 1 : 0, stdout: "apm-test-5\nother\napm-test-9\n", stderr: "" };
    },
    spawn: (bin, args, opts) => {
      calls.push({ bin, args, env: opts.env, stdio: opts.stdio });
      const c = new EventEmitter();
      c.stderr = new EventEmitter();
      c.stdin = { end: (t) => calls.push({ stdin: t }) };
      setImmediate(() => c.emit("exit", 0, null));
      return c;
    },
  };
  const rt = makeDockerRuntime({ io, env: { PATH: "/bin", HOME: "/h", DOCKER_HOST: "unix:///x", GH_TOKEN: "t", NODE_OPTIONS: "o" } });
  assert.deepEqual(await rt.probe({ timeoutMs: 1000 }), { ok: true });
  assert.deepEqual(await rt.build({ tag: "apm-test:abc", dockerfile: "FROM x\n" }), { ok: true });
  assert.deepEqual(await rt.list("apm-test-"), ["apm-test-5", "apm-test-9"]);
  assert.equal(await rt.started("n"), true);
  assert.deepEqual(calls.findLast((c) => c.args?.[0] === "inspect").args, ["inspect", "-f", "{{.State.StartedAt}}", "n"]);
  rt.stop("n");
  rt.rm("n");
  await rt.cp({ from: "n:/a", to: "/b" });
  const build = calls.find((c) => c.args?.[0] === "build");
  assert.deepEqual(build.args, ["build", "-q", "-t", "apm-test:abc", "-"]);
  assert.equal(calls.some((c) => c.stdin === "FROM x\n"), true);
  assert.equal(calls.some((c) => c.args?.includes("--build-arg")), false);
  for (const c of calls.filter((x) => x.env)) assert.deepEqual(Object.keys(c.env).sort(), ["DOCKER_HOST", "HOME", "PATH"], "the client gets its own variables only");
  assert.deepEqual(calls.find((c) => c.args?.[0] === "stop").args, ["stop", "-t", "3", "n"]);
  assert.deepEqual(calls.find((c) => c.args?.[0] === "rm").args, ["rm", "-f", "n"]);
  const run = rt.run({ args: ["--name", "n"] });
  assert.ok(run);
  assert.deepEqual(calls.at(-1).args, ["run", "--name", "n"]);
});

test("no test starts a real container runtime: the default runtime is never called under test/", () => {
  const dir = path.join(ROOT, "test");
  const offenders = fs.readdirSync(dir).filter((f) => /\.(mjs|ts)$/.test(f)).filter((f) => /\bdockerRuntime\s*\.\s*(probe|build|run|stop|cp|rm|list)\b/.test(fs.readFileSync(path.join(dir, f), "utf8")));
  assert.deepEqual(offenders, []);
});

// runTest in this process, with a slot folder and a checkout of the test's own.
async function runBox(over = {}) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  const err = sink();
  const code = await runTest({
    command: "npm test", cwd: dir, testSlots: 1, cores: 12, stderr: err, runner: "container", container: {}, setup: "npm ci",
    env: { APM_TEST_SLOT_DIR: path.join(dir, "slots"), PATH: process.env.PATH },
    ...over,
  });
  return { code, err: err.lines.join(""), dir };
}

test("runTest, container: the exit code of the run is the code of the command, outputs are copied back, the slot and the marker are freed", async () => {
  const rt = fakeRuntime({ run: () => endingChild(7) });
  const r = await runBox({ runtime: rt, container: { image: "i", outputs: ["coverage"] } });
  assert.equal(r.code, 7);
  assert.equal(r.err, "");
  assert.equal(kinds(rt, "cp").length, 1);
  assert.deepEqual(fs.readdirSync(path.join(r.dir, "slots")).filter((f) => /^slot-/.test(f)), []);
  assert.deepEqual(fs.existsSync(path.join(r.dir, ".apm", "test-runs")) ? fs.readdirSync(path.join(r.dir, ".apm", "test-runs")) : [], []);
  assert.equal((await runBox({ runtime: fakeRuntime({ run: () => endingChild(0) }), container: { image: "i" } })).code, 0);
  assert.equal((await runBox({ runtime: fakeRuntime({ run: () => endingChild(127) }), container: { image: "i" } })).code, 127, "a command that cannot start in the container keeps 127");
});

test("runTest, container: an empty command prints the skip line and asks the runtime nothing", async () => {
  const rt = fakeRuntime();
  const r = await runBox({ command: "  ", runtime: rt });
  assert.equal(r.code, 0);
  assert.match(r.err, /Full test: not configured/);
  assert.deepEqual(rt.calls, []);
});

// A command for the host fallback: exits with 3 and says that it ran.
function hostCommand(dir) {
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  const file = path.join(dir, "host.mjs");
  fs.writeFileSync(file, "process.stdout.write(''); process.exit(3);\n");
  return [process.execPath, file].map(quote).join(" ");
}

test("runTest, container: a runtime that does not answer gives one warning line that names the reason, then the host runs it", async () => {
  const dir = tmp();
  const rt = fakeRuntime({ probe: { ok: false, reason: "Cannot connect to the Docker daemon" } });
  const r = await runBox({ cwd: dir, command: hostCommand(dir), runtime: rt });
  assert.equal(r.code, 3, "the host ran the command");
  const warns = r.err.split("\n").filter((l) => /container runner unavailable/.test(l));
  assert.equal(warns.length, 1);
  assert.match(warns[0], /Cannot connect to the Docker daemon/);
  assert.deepEqual(kinds(rt, "run"), []);
});

test("runTest, container: a container that does not start (exit 125, or no docker program) gives one warning line, then the host runs it", async () => {
  for (const start of [() => endingChild(125), () => {
    const e = new EventEmitter();
    e.exitCode = null;
    e.signalCode = null;
    setImmediate(() => e.emit("error", new Error("spawn docker ENOENT")));
    return e;
  }]) {
    const dir = tmp();
    const rt = fakeRuntime({ run: start, started: false });
    const r = await runBox({ cwd: dir, command: hostCommand(dir), runtime: rt, container: { image: "i", outputs: ["coverage"] } });
    assert.equal(r.code, 3);
    assert.equal(r.err.split("\n").filter((l) => /container runner unavailable/.test(l)).length, 1);
    assert.match(r.err, /did not start/);
    assert.deepEqual(kinds(rt, "cp"), [], "nothing is copied back after a failed start");
    assert.equal(kinds(rt, "rm").length, 1, "the container is removed");
  }
});

test("runTest, container: a command that exits with 125 in a container that started is the result, with no second run on the host", async () => {
  const rt = fakeRuntime({ run: () => endingChild(125), started: true });
  const r = await runBox({ runtime: rt, container: { image: "i", outputs: ["coverage"] } });
  assert.equal(r.code, 125);
  assert.equal(r.err, "", "no fallback warning");
  assert.equal(kinds(rt, "started").length, 1);
  assert.equal(kinds(rt, "cp").length, 1, "the outputs are copied back");
});

test("a slot that names a container removes the container when its owners are gone, so the slot count holds after a tree kill", () => {
  const dir = tmp();
  const live = new Set([1, 20]);
  const alive = (p) => live.has(p);
  const reaped = [];
  assert.equal(acquireSlot(dir, 1, { pid: 1, alive, reap: (n) => reaped.push(n) }).taken, true);
  recordChild(dir, 1, 20, "apm-test-1");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "slot-1.json"), "utf8")).container, "apm-test-1");
  assert.equal(acquireSlot(dir, 1, { pid: 2, alive, reap: (n) => reaped.push(n) }).taken, false, "the client lives: the slot is taken");
  assert.deepEqual(reaped, []);
  live.clear();
  assert.equal(acquireSlot(dir, 1, { pid: 2, alive, reap: (n) => reaped.push(n) }).taken, true, "wrapper and client are gone: the slot frees");
  assert.deepEqual(reaped, ["apm-test-1"], "and its container goes with it");
});

test("runTest, container: a failed image build falls back to the host with one warning line", async () => {
  const dir = tmp();
  const r = await runBox({ cwd: dir, command: hostCommand(dir), runtime: fakeRuntime({ build: { ok: false, reason: "pull access denied" } }) });
  assert.equal(r.code, 3);
  assert.match(r.err, /image build failed \(pull access denied\)/);
});

// The signal test runs the wrapper in its own process, as the CLI does: a fake runtime whose "container" is a node child.
const HARNESS = `import fs from "node:fs";
import { spawn } from "node:child_process";
import { runTest } from ${JSON.stringify(pathToFileURL(path.join(ROOT, "workflow", "lib", "test-slot.mjs")).href)};
const { log, slotDir, cwd, mode } = JSON.parse(process.env.HARNESS);
const note = (t) => fs.appendFileSync(log, t + "\\n");
const runtime = {
  probe: async () => ({ ok: true }),
  list: async () => [],
  // mode "build": the image build waits until a signal ends the wrapper. A timer keeps the event loop alive, as the real
  // build process does; without it Node ends a program that waits on a promise that never settles.
  build: async () => (note("build"), mode === "build" ? new Promise(() => setInterval(() => {}, 1000)) : { ok: true }),
  cp: async () => note("cp"),
  rm: async (n) => note("rm " + n),
  stop: (n) => note("stop " + n),
  started: async () => true,
  run: () => {
    const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    note("run " + c.pid);
    return c;
  },
};
process.exit(await runTest({ command: "npm test", cwd, testSlots: 1, cores: 12, runner: "container", container: mode === "build" ? {} : { image: "i" }, runtime, env: { ...process.env, APM_TEST_SLOT_DIR: slotDir } }));
`;

// Starts the harness, waits until the log matches `ready`, sends `signal` and returns what happened.
async function signalRun({ mode, ready, signal }) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "package.json"), "{}");
  const harness = path.join(dir, "harness.mjs");
  fs.writeFileSync(harness, HARNESS);
  const log = path.join(dir, "log");
  const slotDir = path.join(dir, "slots");
  const env = { ...process.env, HARNESS: JSON.stringify({ log, slotDir, cwd: dir, mode }) };
  delete env.CI;
  const p = spawn(process.execPath, [harness], { env, stdio: "ignore" });
  const done = new Promise((resolve) => p.on("exit", (code, sig) => resolve({ code, signal: sig })));
  const end = Date.now() + 10_000;
  while (!(fs.existsSync(log) && ready.test(fs.readFileSync(log, "utf8")))) {
    if (Date.now() > end) throw new Error(`the wrapper never reached ${ready}`);
    await new Promise((r) => setTimeout(r, 25));
  }
  const containerPid = Number(/^run (\d+)$/m.exec(fs.readFileSync(log, "utf8"))?.[1]);
  p.kill(signal);
  const r = await done;
  if (containerPid)
    try {
      process.kill(-containerPid, "SIGKILL");
    } catch (e) {
      ignore("the fake container is already gone", e);
    }
  const runs = path.join(dir, ".apm", "test-runs");
  return {
    ...r,
    pid: p.pid,
    lines: fs.readFileSync(log, "utf8"),
    slots: fs.readdirSync(slotDir).filter((f) => /^slot-/.test(f)),
    markers: fs.existsSync(runs) ? fs.readdirSync(runs) : [],
  };
}

for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  test(`runTest, container: ${signal} stops the container by name, frees the slot and the marker, and the wrapper dies of the signal`, async () => {
    const r = await signalRun({ mode: "run", ready: /^run \d+$/m, signal });
    assert.equal(r.signal, signal, "the wrapper dies of the signal");
    assert.match(r.lines, new RegExp(`^stop apm-test-${r.pid}$`, "m"));
    assert.match(r.lines, new RegExp(`^rm apm-test-${r.pid}$`, "m"));
    assert.doesNotMatch(r.lines, /^cp$/m, "no copy after a signal");
    assert.deepEqual(r.slots, []);
    assert.deepEqual(r.markers, []);
  });
}

test("runTest, container: a signal during the image build ends the wrapper, frees the slot and the marker, and starts no container", async () => {
  const r = await signalRun({ mode: "build", ready: /^build$/m, signal: "SIGTERM" });
  assert.equal(r.signal, "SIGTERM");
  assert.doesNotMatch(r.lines, /^run /m, "no container started");
  assert.deepEqual(r.slots, []);
  assert.deepEqual(r.markers, []);
});
