// The container runner of `apm-flow test` (`engine.hostLoad.testRunner: container`). It runs `commands.test` in a Linux
// container, on a copy of the checkout that lives inside the container, so a test run cannot slow the host file system
// (fseventsd) and cannot change the checkout. The checkout is mounted read-only. The container copies it (without
// node_modules and .apm), installs the dependencies as a user that is not root, and runs the command. After the run the
// kit copies back only the repository-relative `testContainer.outputs` paths with `docker cp`: no mount lets the run write
// to the host.
// Every call to the container runtime goes through one injected `runtime` object, so tests use a fake. The default
// is `dockerRuntime`, a Docker-compatible CLI (Docker Desktop and OrbStack both give `docker`).
// The container gets only the variables of ENV_ALLOW that `neverFollow` does not match. The image build gets none.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { firstLine as firstLineOf } from "../../shared/helpers.mjs";
import { ignore } from "../../shared/ignore.mjs";
import { safeRelPath } from "../../shared/safe-rel-path.mjs";
import { neverFollow } from "./broker-vars.mjs";
import { gitDirs } from "./git-dirs.mjs";
import { isInside } from "./paths.mjs";
import { isAlive } from "./test-slot.mjs";

const NAME_PREFIX = "apm-test-";
const CACHE_VOLUME = "apm-test-cache";
// The variables the kit may pass to the container: output and CI switches only. Never a credential, never a loader name.
export const ENV_ALLOW = ["CI", "FORCE_COLOR", "NO_COLOR"];
const SRC = "/src";
const WORK = "/tmp/apm-work";
const CACHE = "/apm-cache";
const PROBE_MS = 5_000;

// The variables of `env` that go into the container: the allowlist, filtered again by `neverFollow`.
export function containerEnv(env) {
  const out = {};
  for (const name of ENV_ALLOW) if (typeof env?.[name] === "string" && !neverFollow(name)) out[name] = env[name];
  return out;
}

// The Node major of the image: the first whole number of `engines.node` in package.json, else the running Node.
export function nodeMajor(root) {
  try {
    const range = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))?.engines?.node;
    const m = typeof range === "string" ? /\d+/.exec(range) : null;
    if (m) return m[0];
  } catch (e) {
    ignore("no readable package.json: the running Node decides", e);
  }
  return process.versions.node.split(".")[0];
}

export function defaultDockerfile(major) {
  return [
    `FROM node:${major}`,
    "RUN apt-get update && apt-get install -y --no-install-recommends git python3 && rm -rf /var/lib/apt/lists/*",
    `RUN mkdir -p ${CACHE} && chown 1000:1000 ${CACHE}`,
    "USER 1000:1000",
    "",
  ].join("\n");
}

const tagOf = (text) => `apm-test:${crypto.createHash("sha256").update(text).digest("hex").slice(0, 12)}`;

// The path of the Dockerfile: a regular file that is no link, inside the checkout. The checkout belongs to the branch under
// test, so a link must not make the kit read another file (a credential, or a device that never ends).
function dockerfilePath(root, rel) {
  const file = path.join(root, rel);
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw new Error(`testContainer.dockerfile "${rel}" is not a regular file (a link or a device is refused)`);
  if (!isInside(fs.realpathSync(file), fs.realpathSync(root))) throw new Error(`testContainer.dockerfile "${rel}" is outside the checkout`);
  return file;
}

// What image to use: { image } for a configured image, or { dockerfile (text), tag } to build. The tag is a hash of the
// text, so a later run finds the image again. A `testContainer.dockerfile` is read from the checkout.
export const missingImage = (cfg, npm) => !npm && !cfg.image && !cfg.dockerfile
  ? "No root package.json. Set testContainer.image or testContainer.dockerfile, or remove testContainer to use the host."
  : null;

export function imageSpec(root, cfg = {}) {
  if (cfg.image) return { image: cfg.image };
  let text;
  if (cfg.dockerfile) {
    if (!safeRelPath(cfg.dockerfile)) throw new Error(`testContainer.dockerfile "${cfg.dockerfile}" is not a safe repository path`);
    text = fs.readFileSync(dockerfilePath(root, cfg.dockerfile), "utf8");
  } else text = defaultDockerfile(nodeMajor(root));
  return { dockerfile: text, tag: tagOf(text) };
}

const sh = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

// The shell script that runs in the container. `dirs` is { gitdir, gitcommon } of the host checkout (git-dirs.mjs): in a
// linked worktree `.git` is a file that points into the primary checkout, so the copy gets a repository of its own
// whose objects come from the read-only mounted `objects` folder of the common dir. The host resolves HEAD (`head`, a
// hex object id), so no git command in the container reads the host repository or its config.
const HEX_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function containerScript({ command, setup, dirs = {}, head }) {
  const lines = [
    "set -e",
    `export npm_config_cache=${CACHE}`,
    '[ -w "${HOME:-/}" ] || export HOME=/tmp',
    "export GIT_CONFIG_GLOBAL=/tmp/apm-gitconfig",
    "git config --global --add safe.directory '*'",
    `mkdir -p ${WORK}`,
    `cd ${SRC}`,
    `tar cf - --exclude=node_modules --exclude=.apm . | (cd ${WORK} && tar xf -)`,
    `cd ${WORK}`,
  ];
  if (dirs.gitdir && dirs.gitcommon) {
    if (!HEX_ID.test(String(head))) throw new Error("the HEAD of the linked worktree is not a hex object id");
    const objects = `${dirs.gitcommon}/objects`;
    const fail = `test-slot: cannot make the copy of the linked worktree a git repository (alternates ${objects}); the container runtime must share that path and user 1000 must read it`;
    lines.push(
      "if [ -f .git ]; then",
      "  rm -f .git",
      `  git init -q && echo ${sh(objects)} > .git/objects/info/alternates && git update-ref HEAD ${sh(head)} && git reset -q || {`,
      `    echo ${sh(fail)} >&2`,
      "    exit 1",
      "  }",
      "fi",
    );
  }
  if (setup) lines.push(setup);
  lines.push("set +e", command, "exit $?");
  return lines.join("\n");
}

// The arguments of `docker run`.
export function runArgs({ name, image, cwd, dirs = {}, env, script }) {
  for (const p of [cwd, dirs.gitcommon].filter(Boolean)) if (p.includes(",")) throw new Error(`the path "${p}" has a comma, which a container mount cannot take`);
  const mount = (src, dst) => ["--mount", `type=bind,src=${src},dst=${dst},readonly`];
  const args = ["--name", name, "--init", "--user", "1000:1000", ...mount(cwd, SRC)];
  // Only the object store: the host config, hooks and refs never reach the container.
  if (dirs.gitcommon && dirs.gitdir) args.push(...mount(`${dirs.gitcommon}/objects`, `${dirs.gitcommon}/objects`));
  args.push("--mount", `type=volume,src=${CACHE_VOLUME},dst=${CACHE}`);
  for (const [k, v] of Object.entries(env)) args.push("-e", `${k}=${v}`);
  args.push(image, "sh", "-c", script);
  return args;
}

// The folder of an output in the checkout, or null when the copy could leave the checkout: the checkout belongs to the
// branch under test, so a link in it must not send `docker cp` to another place.
function outputDest(cwd, out) {
  const target = path.join(cwd, out);
  try {
    if (fs.lstatSync(target).isSymbolicLink()) return null;
  } catch (e) {
    ignore("the output does not exist in the checkout yet", e);
  }
  const parent = path.dirname(target);
  let existing = parent;
  while (!fs.existsSync(existing)) existing = path.dirname(existing);
  if (!isInside(fs.realpathSync(existing), fs.realpathSync(cwd))) return null;
  fs.mkdirSync(parent, { recursive: true });
  return parent;
}

// Copies one output path out of the container; a failure is a warning line, and the next output still gets its turn.
async function copyOutput({ runtime, name, cwd, out, warn }) {
  try {
    const dest = outputDest(cwd, out);
    if (!dest) throw new Error("the path leaves the checkout through a link");
    await runtime.cp({ from: `${name}:${WORK}/${out}`, to: dest });
  } catch (e) {
    warn?.(`test-slot: output ${out} not copied back: ${e.message}\n`);
  }
}

// The HEAD of the checkout, resolved on the host; null when git cannot tell.
function headOf(cwd) {
  try {
    return spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).stdout.trim() || null;
  } catch {
    return null;
  }
}

// The HEAD for the script of a linked worktree (undefined elsewhere). Throws when the host cannot give a hex object id.
function linkedHead(dirs, cwd, head) {
  if (!dirs.gitdir || !dirs.gitcommon) return undefined;
  const sha = head ?? headOf(cwd);
  if (!HEX_ID.test(String(sha))) throw new Error("the HEAD of the linked worktree cannot be resolved on the host");
  return sha;
}

// Prepares one container run: asks the runtime, removes the containers of dead wrappers, gets the image. Returns
// { ok: false, reason } when the run cannot happen in a container (the caller falls back to the host), else
// { ok: true, name, start(), finish(code), stop() }. `start()` returns the child process of the run, with `pid`,
// `exitCode`, `signalCode` and the events `exit` and `error`.
async function probeContainer(cwd, cfg, runtime, signal) {
  const reason = missingImage(cfg, fs.existsSync(path.join(cwd, "package.json")));
  if (reason) return { ok: false, reason };
  const probe = await runtime.probe({ timeoutMs: PROBE_MS, signal });
  if (!probe.ok) return { ok: false, reason: `no container runtime answers (${probe.reason})` };
  return probe;
}

export async function prepareContainer({ command, setup = "", cwd, cfg = {}, env = process.env, runtime, pid = process.pid, signal, dirs, head, alive = isAlive }) {
  const probe = await probeContainer(cwd, cfg, runtime, signal);
  if (!probe.ok) return probe;
  let spec;
  try {
    spec = imageSpec(cwd, cfg);
    for (const out of cfg.outputs ?? []) if (!safeRelPath(out)) throw new Error(`testContainer.outputs "${out}" is not a safe repository path`);
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  try {
    for (const old of await runtime.list(NAME_PREFIX)) {
      const n = Number(old.slice(NAME_PREFIX.length));
      // The name of this wrapper is stale too: the pid belonged to an earlier run.
      if (Number.isInteger(n) && (n === pid || !alive(n))) await runtime.rm(old);
    }
  } catch (e) {
    ignore("a failed sweep leaves an old container behind and never stops the run", e);
  }
  let image = spec.image;
  if (!image) {
    const built = await runtime.build({ tag: spec.tag, dockerfile: spec.dockerfile, signal });
    if (!built.ok) return { ok: false, reason: `image build failed (${built.reason})` };
    image = spec.tag;
  }
  const name = `${NAME_PREFIX}${pid}`;
  const gd = dirs ?? gitDirs(cwd);
  let args;
  try {
    args = runArgs({ name, image, cwd, dirs: gd, env: containerEnv(env), script: containerScript({ command, setup, dirs: gd, head: linkedHead(gd, cwd, head) }) });
  } catch (e) {
    return { ok: false, reason: e.message };
  }
  return {
    ok: true,
    name,
    start: () => runtime.run({ args }),
    stop: () => runtime.stop(name),
    // Whether the container ever ran: tells a start failure of `docker run` from a command that exits with 125.
    started: async () => Boolean(await runtime.started(name)),
    // After the run: copies the outputs back (not after a signal) and removes the container.
    async finish({ copy, warn }) {
      try {
        if (copy) for (const out of cfg.outputs ?? []) await copyOutput({ runtime, name, cwd, out, warn });
      } finally {
        await runtime.rm(name);
      }
    },
  };
}

// The environment of the runtime client itself (the `docker` program): where to find it and its daemon. It never goes into
// a container or an image build.
const CLIENT_ENV = /^(?:PATH|HOME|USER|DOCKER_.*|XDG_RUNTIME_DIR|TMPDIR)$/;
const clientEnv = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => CLIENT_ENV.test(k)));
const firstLine = (text) => firstLineOf(text) || "no message";

// The Docker CLI runtime. `io` holds the process functions; tests give a fake one to check the arguments.
export function makeDockerRuntime({ io = { spawn, spawnSync }, env = process.env, bin = "docker" } = {}) {
  const cenv = () => clientEnv(env);
  const sync = (args, opts = {}) => io.spawnSync(bin, args, { encoding: "utf8", env: cenv(), ...opts });
  const async_ = (args, { input, signal, timeoutMs } = {}) => new Promise((resolve) => {
    const child = io.spawn(bin, args, { env: cenv(), stdio: [input === undefined ? "ignore" : "pipe", "ignore", "pipe"], signal });
    let err = "";
    child.stderr?.on("data", (d) => { err += d; });
    const timer = timeoutMs ? setTimeout(() => child.kill("SIGKILL"), timeoutMs) : null;
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, reason: e.code === "ABORT_ERR" ? "stopped" : e.message }); });
    child.on("exit", (code, sig) => {
      clearTimeout(timer);
      resolve(code === 0 ? { ok: true } : { ok: false, reason: sig ? `${bin} was stopped by ${sig}${timeoutMs ? " (time limit)" : ""}` : firstLine(err) });
    });
    if (input !== undefined) child.stdin.end(input);
  });
  return {
    probe: ({ timeoutMs, signal } = {}) => async_(["version", "--format", "{{.Server.Version}}"], { timeoutMs, signal }),
    async build({ tag, dockerfile, signal }) {
      if (sync(["image", "inspect", tag]).status === 0) return { ok: true };
      // The Dockerfile comes on stdin with no build context, no --build-arg and no host environment.
      return async_(["build", "-q", "-t", tag, "-"], { input: dockerfile, signal });
    },
    run: ({ args }) => io.spawn(bin, ["run", ...args], { stdio: "inherit", env: cenv(), detached: true }),
    stop: (name) => {
      sync(["stop", "-t", "3", name], { timeout: 15_000 });
    },
    async cp({ from, to }) {
      const r = sync(["cp", from, to]);
      if (r.status !== 0) throw new Error(`docker cp ${from}: ${firstLine(r.stderr)}`);
    },
    rm: (name) => {
      sync(["rm", "-f", name]);
    },
    // A container that was created but never started has the zero time `0001-01-01...`; a missing one fails the call.
    async started(name) {
      const r = sync(["inspect", "-f", "{{.State.StartedAt}}", name]);
      return r.status === 0 && !String(r.stdout).startsWith("0001-");
    },
    async list(prefix) {
      const r = sync(["ps", "-a", "--filter", `name=^${prefix}`, "--format", "{{.Names}}"]);
      return r.status === 0 ? String(r.stdout).split("\n").filter((n) => n.startsWith(prefix)) : [];
    },
  };
}

export const dockerRuntime = makeDockerRuntime();
