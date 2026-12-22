// permissions.readable: directories every role may read, never write or run from; credentials stay denied.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { decide, readableEntry } from "../workflow/lib/broker.mjs";
import { readableCheck } from "../workflow/lib/doctor.mjs";
import { globOrNull } from "../workflow/lib/engine/permissions.mjs";
import { explain, formatExplain } from "../workflow/lib/explain.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";
import { invariant } from "../workflow/lib/rules.mjs";
import { readableDirs } from "../workflow/lib/skills.mjs";
import { validateValue } from "../shared/config-schema.mjs";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "readable-")));
const dir = path.join(base, "global");
const home = path.join(base, "home");
fs.mkdirSync(path.join(dir, "@getpaseo"), { recursive: true });
fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
fs.writeFileSync(path.join(dir, "x.js"), "x");
const link = path.join(base, "link");
fs.symlinkSync(dir, link);

const ctxFor = (entries) => ({ worktree: "/r/.worktrees/issue-1", repo: "/r", home, commands: {}, checks: {}, readable: readableDirs({ permissions: { readable: entries } }, home) });
const bash = (command) => ({ id: "p", provider: "claude", name: "Bash", kind: "tool", input: { command } });
const read = (file) => ({ id: "p", provider: "claude", name: "Read", kind: "tool", input: { file_path: file } });
const ask = (role, request, ctx) => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants: [], request, ctx });

test("readable: a listed directory reads like the worktree, for every role (AC-1)", () => {
  const ctx = ctxFor([dir]);
  for (const role of ["implementer", "reviewer", "verifier"]) {
    const d = ask(role, bash(`grep -rl acquireCurrent ${dir}/@getpaseo`), ctx);
    assert.deepEqual([d.decision, d.rule], ["approve", "rule:read-search"], role);
    assert.equal(ask(role, read(`${dir}/x.js`), ctx).decision, "approve", role);
    assert.equal(ask(role, bash(`cat ${dir}/x.js`), ctx).decision, "approve", role);
  }
  // The symlinked entry reads through either spelling.
  const viaLink = ctxFor([link]);
  assert.equal(ask("reviewer", bash(`cat ${link}/x.js`), viaLink).decision, "approve");
  assert.equal(ask("reviewer", bash(`cat ${dir}/x.js`), viaLink).decision, "approve");
  // Without the entry the same read is not approved (AC-4).
  assert.notEqual(ask("reviewer", bash(`cat ${dir}/x.js`), ctxFor([])).decision, "approve");
  assert.notEqual(ask("reviewer", read(`${dir}/x.js`), ctxFor([])).decision, "approve");
});

test("readable: writes, deletes and running a program from it are not approved through the entry (AC-2)", () => {
  const ctx = ctxFor([dir]);
  for (const cmd of [`rm ${dir}/x.js`, `echo x > ${dir}/x.js`, `node ${dir}/x.mjs`, `cp ${dir}/x.js ${dir}/y.js`, `sed -i s/x/y/ ${dir}/x.js`]) {
    assert.notEqual(ask("implementer", bash(cmd), ctx).decision, "approve", cmd);
  }
  assert.notEqual(ask("implementer", { id: "p", provider: "claude", name: "Edit", kind: "tool", input: { file_path: `${dir}/x.js` } }, ctx).decision, "approve");
});

test("readable: `~` cannot reach the credential directories (AC-3)", () => {
  const ctx = ctxFor(["~"]);
  // The entry itself is refused (it holds the credential directories), so a recursive search of ~ is not approved either.
  for (const cmd of ["cat ~/notes.txt", "grep -r PRIVATE ~", "rg -uu aws_secret ~"]) assert.notEqual(ask("implementer", bash(cmd), ctx).decision, "approve", cmd);
  assert.notEqual(ask("implementer", { id: "p", provider: "claude", name: "Grep", kind: "tool", input: { path: home, pattern: "KEY" } }, ctx).decision, "approve");
  for (const cmd of ["cat ~/.ssh/id_rsa", "cat ~/.config/apm/x", "cat ~/.gnupg/pubring.kbx", "cat ~/.aws/credentials", "cat ~/.netrc", "cat ~/.config/gh/hosts.yml", "cat ~/.ss*/id_rsa", "cat ~/.netr?", "cat ~/.n*rc", `cat ${home}/.ssh/id_rsa`]) {
    const d = ask("implementer", bash(cmd), ctx);
    assert.deepEqual([d.decision, d.rule], ["deny", "invariant:credentials"], cmd);
  }
  assert.equal(ask("implementer", read(`${home}/.ssh/id_rsa`), ctx).rule, "invariant:credentials");
  // Ordinary text that only resembles a credential path stays unaffected.
  for (const cmd of ["grep -rn sshd src", "cat docs/.sshd_config", "grep aws package.json", "cat notes.aws", "grep -rn x ./not.ssh"]) {
    assert.equal(invariant({ kind: "command", words: cmd.split(/\s+/), cmd }, "implementer"), null, cmd);
  }
});

test("readable: git, mv and cd cannot change a readable directory", () => {
  const ctx = ctxFor([dir]);
  for (const cmd of [`git -C ${dir} reset --hard`, `git -C ${dir} commit -am x`, `git -C ${dir} push origin feature`, `cd ${dir} && git reset --hard`, `mv ${dir}/x.js .apm/tmp/`]) {
    for (const role of ["implementer", "verifier"]) assert.notEqual(ask(role, bash(cmd), ctx).decision, "approve", `${role}: ${cmd}`);
  }
  // Reading stays possible: git read commands and cp into the scratch directory.
  assert.equal(ask("reviewer", bash(`git -C ${dir} log --oneline`), ctx).decision, "approve");
  assert.equal(ask("implementer", bash(`cp ${dir}/x.js .apm/tmp/x.js`), ctx).decision, "approve");
  // A git command on the worktree itself is unchanged.
  assert.equal(ask("implementer", bash("git -C /r/.worktrees/issue-1 commit -am x"), ctx).decision, "approve");
});

test("readable: an entry that is, holds, links to or lies in a credential path is refused", () => {
  const keys = path.join(base, "keys");
  fs.symlinkSync(path.join(home, ".ssh"), keys);
  fs.mkdirSync(path.join(home, "dotfiles"), { recursive: true });
  fs.symlinkSync(path.join(home, "dotfiles"), path.join(home, ".codex"));
  for (const entry of ["/", base, "~", home, "~/.ssh", keys, "~/.codex", "~/.claude", "~/.config"]) {
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(home, ".config"), { recursive: true });
    assert.deepEqual(readableDirs({ permissions: { readable: [entry] } }, home), [], entry);
    assert.equal(readableCheck({ permissions: { readable: [entry] } }, home).ok, false, entry);
  }
  assert.equal(ask("implementer", bash(`cat ${keys}/id_rsa`), ctxFor([keys])).decision === "approve", false);
  fs.mkdirSync(path.join(home, ".paseo", "worktrees", "w"), { recursive: true });
  assert.equal(readableDirs({ permissions: { readable: ["~/.paseo/worktrees/w"] } }, home).length, 1);
});

test("readable: a search for the text of a credential name is not a read of it", () => {
  for (const cmd of [`grep -rn "\\.ssh" workflow/`, `rg -n "\\.netrc|\\.aws" .`, "jq .aws config.json", "grep -rn -e .gnupg src"]) {
    assert.equal(invariant({ kind: "command", words: cmd.split(/\s+/), cmd }, "implementer"), null, cmd);
  }
  const msg = ["git", "commit", "-m", "docs: mention ~/.ssh"];
  assert.equal(invariant({ kind: "command", words: msg, cmd: msg.join(" ") }, "implementer"), null);
  // `-m` of another git command is not a message: `git log -m` takes paths.
  const log = ["git", "log", "-m", "~/.ssh/id_rsa"];
  assert.equal(invariant({ kind: "command", words: log, cmd: log.join(" ") }, "implementer"), "credentials");
  // Through the broker, where the parser splits the words.
  assert.notEqual(ask("implementer", bash(`git commit -m "docs: mention ~/.ssh"`), ctxFor([])).rule, "invariant:credentials");
  for (const cmd of ["grep -rn key ~/.ssh", "jq . ~/.aws/credentials", "grep -f ~/.netrc src", "grep -e key ~/.gnupg/x"]) {
    assert.equal(invariant({ kind: "command", words: cmd.split(/\s+/), cmd }, "implementer"), "credentials", cmd);
  }
});

test("readable: entries resolve to real paths and relative or missing ones are dropped", () => {
  const r = readableDirs({ permissions: { readable: ["relative/x", path.join(base, "nope"), link, "~/global"] } }, base);
  assert.deepEqual(r.map((e) => e.entry), [link, "~/global"]);
  assert.deepEqual(r[0].dirs, [link, dir]);
  assert.equal(readableEntry(`${dir}/x.js`, ctxFor([link])), link);
  assert.equal(readableEntry("/etc/hosts", ctxFor([link])), null);
});

test("readable: permissions explain names the matching entry (AC-5)", () => {
  const config = { root: "/r", permissions: { readable: [dir] }, commands: {}, checks: {} };
  const e = explain({ config, role: "reviewer", command: `grep -rl x ${dir}/@getpaseo`, cwd: "/r/.worktrees/issue-1", state: "/r/.state" });
  assert.equal(e.decision, "allow");
  assert.equal(e.readable, `${dir} (permissions.readable)`);
  assert.match(formatExplain(e), /readable:\s+.*permissions\.readable/);
  assert.equal(explain({ config: { ...config, permissions: {} }, role: "reviewer", command: "ls", cwd: "/r/.worktrees/issue-1", state: "/r/.state" }).readable, null);
});

// A fake home with each built-in skills directory, a Claude plugin cache, and closed neighbours.
const skillHome = path.join(base, "skill-home");
const skillDirs = [".claude/skills", ".agents/skills", ".gemini/config/skills", ".codebuddy/skills", ".config/opencode/skills", ".config/muse/skills", ".claude/plugins/cache/mk/pl/1.0.0/skills"];
for (const d of [...skillDirs, ".claude/plugins/data/pl", ".claude/plugins/cache/mk/pl/1.0.0/hooks", ".codex/skills"]) {
  fs.mkdirSync(path.join(skillHome, d), { recursive: true });
  fs.writeFileSync(path.join(skillHome, d, "f.md"), "x");
}
fs.writeFileSync(path.join(skillHome, ".claude/plugins/installed_plugins.json"), "{}");
const realpath = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};
const skillCtx = (permissions = {}, h = skillHome) => ({ worktree: "/r/.worktrees/issue-1", repo: "/r", home: h, commands: {}, checks: {}, realpath, readable: readableDirs({ permissions }, h) });

test("readable: built-in skills directories are readable for every role with no config (AC-1)", () => {
  const ctx = skillCtx();
  for (const role of ["implementer", "verifier", "reviewer", "planner"]) {
    for (const d of skillDirs) {
      const f = path.join(skillHome, d, "f.md");
      assert.equal(ask(role, bash(`cat ${f}`), ctx).decision, "approve", `${role} cat ${d}`);
      assert.equal(ask(role, bash(`grep -rn x ${path.dirname(f)}`), ctx).decision, "approve", `${role} grep ${d}`);
      assert.equal(ask(role, read(f), ctx).decision, "approve", `${role} Read ${d}`);
    }
  }
});

test("readable: plugin state, the legacy Codex skills and credential-linked skills stay closed (AC-2)", () => {
  const ctx = skillCtx();
  for (const f of [".claude/plugins/data/pl/f.md", ".claude/plugins/installed_plugins.json", ".claude/plugins/cache/mk/pl/1.0.0/hooks/f.md", ".codex/skills/f.md"]) {
    const d = ask("reviewer", read(path.join(skillHome, f)), ctx);
    assert.notEqual(d.decision, "approve", f);
    assert.equal(d.rule, "rule:read-outside", f);
  }
  const linked = path.join(base, "linked-home");
  fs.mkdirSync(path.join(linked, ".ssh"), { recursive: true });
  fs.mkdirSync(path.join(linked, ".claude"), { recursive: true });
  fs.symlinkSync(path.join(linked, ".ssh"), path.join(linked, ".claude", "skills"));
  assert.deepEqual(readableDirs({}, linked).filter((r) => r.source === "built-in skills"), []);
});

test("readable: a link out of a built-in skills directory does not widen what is readable (AC-2)", () => {
  const h = path.join(base, "link-home");
  const version = path.join(h, ".claude/plugins/cache/mk/pl/1.0.0");
  fs.mkdirSync(path.join(version, "skills"), { recursive: true });
  fs.mkdirSync(path.join(h, ".claude/plugins/data"), { recursive: true });
  fs.mkdirSync(path.join(h, ".other"), { recursive: true });
  fs.writeFileSync(path.join(h, ".claude/plugins/data/state.json"), "x");
  fs.writeFileSync(path.join(h, ".other/login.json"), "x");
  fs.writeFileSync(path.join(version, "skills/ok.md"), "x");
  // A file inside the skills directory that links to a file in the home directory.
  fs.symlinkSync(path.join(h, ".other/login.json"), path.join(version, "skills/login.md"));
  let ctx = skillCtx({}, h);
  assert.equal(ask("reviewer", read(path.join(version, "skills/ok.md")), ctx).decision, "approve");
  assert.notEqual(ask("reviewer", read(path.join(version, "skills/login.md")), ctx).decision, "approve");
  assert.notEqual(ask("reviewer", bash(`cat ${version}/skills/login.md`), ctx).decision, "approve");
  assert.notEqual(ask("reviewer", bash(`cat ${version}/skills/../../../data/state.json`), ctx).decision, "approve");
  // The skills directory itself links to the plugins directory: the entry is dropped.
  const evil = path.join(h, ".claude/plugins/cache/mk/pl/2.0.0");
  fs.mkdirSync(evil, { recursive: true });
  fs.symlinkSync(path.join(h, ".claude/plugins"), path.join(evil, "skills"));
  ctx = skillCtx({}, h);
  assert.ok(!ctx.readable.some((r) => r.entry === path.join(evil, "skills")));
  assert.notEqual(ask("reviewer", read(path.join(evil, "skills/data/state.json")), ctx).decision, "approve");
  // A provider skills directory that links into a non-skills directory is dropped too.
  fs.mkdirSync(path.join(h, ".codebuddy"), { recursive: true });
  fs.symlinkSync(path.join(h, ".claude"), path.join(h, ".codebuddy/skills"));
  assert.ok(!skillCtx({}, h).readable.some((r) => r.entry.endsWith(".codebuddy/skills")));
});

test("readable: a built-in skills directory is read-only, not a place to write or run from (AC-3)", () => {
  const ctx = skillCtx();
  const f = path.join(skillHome, ".claude/skills/f.md");
  for (const cmd of [`rm ${f}`, `echo x > ${f}`, `node ${f}`, `sed -i s/x/y/ ${f}`, `NODE_PATH=${path.dirname(f)} node x.mjs`]) {
    assert.notEqual(ask("implementer", bash(cmd), ctx).decision, "approve", cmd);
  }
  assert.notEqual(ask("implementer", { id: "p", provider: "claude", name: "Edit", kind: "tool", input: { file_path: f } }, ctx).decision, "approve");
});

test("readable: built-in entries come first and carry their source (AC-4)", () => {
  const r = readableDirs({ permissions: { readable: [dir] } }, skillHome);
  assert.equal(r.at(-1).source, "permissions.readable");
  assert.ok(r.slice(0, -1).every((e) => e.source === "built-in skills"));
  assert.equal(r.length, skillDirs.length + 1);
});

test("readable: permissions explain names the built-in skills source (AC-4)", () => {
  const saved = process.env.HOME;
  process.env.HOME = skillHome;
  try {
    const config = { root: "/r", permissions: { readable: [dir] }, commands: {}, checks: {} };
    const f = path.join(skillHome, ".claude/skills/f.md");
    const e = explain({ config, role: "reviewer", command: `cat ${f}`, cwd: "/r/.worktrees/issue-1", state: "/r/.state" });
    assert.equal(e.decision, "allow");
    assert.equal(e.readable, `${path.dirname(f)} (built-in skills)`);
    assert.match(formatExplain(e), /readable:\s+.*\(built-in skills\)/);
    assert.equal(explain({ config, role: "reviewer", command: `cat ${dir}/x.js`, cwd: "/r/.worktrees/issue-1", state: "/r/.state" }).readable, `${dir} (permissions.readable)`);
  } finally {
    process.env.HOME = saved;
  }
});

test("readable: doctor warns about /, ~, credential-holding, relative and missing entries (AC-6)", () => {
  const ok = readableCheck({ permissions: { readable: [dir] } }, home);
  assert.equal(ok.ok, true, ok.detail);
  assert.equal(readableCheck({}, home).ok, true);
  for (const [entry, why] of [["/", "whole filesystem"], ["~", "home directory"], [base, "home directory or an ancestor"], [home, "home directory"], ["~/.ssh", "contains credentials"], ["rel/x", "relative"], [path.join(base, "nope"), "missing"]]) {
    const c = readableCheck({ permissions: { readable: [entry] } }, home);
    assert.equal(c.ok, false, entry);
    assert.ok(c.detail.includes(why), `${entry}: ${c.detail}`);
  }
});

test("readable: the schema accepts the key and rejects a non-list (AC-7)", () => {
  assert.deepEqual(validateValue({ permissions: { readable: ["/opt/x", "~/y"] } }), { errors: [], warnings: [] });
  assert.ok(validateValue({ permissions: { readable: "/opt/x" } }).errors.length);
});

// The run's own worktree, repository and state directory: a symlink inside them must not reach a file outside them.
const rr = path.join(base, "real-run");
const wt = path.join(rr, "wt");
const repoDir = path.join(rr, "repo");
const outside = path.join(rr, "outside");
for (const d of [wt, repoDir, outside, path.join(wt, "src")]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(outside, "secret"), "s");
fs.writeFileSync(path.join(outside, "x"), "x");
fs.writeFileSync(path.join(wt, "src", "a.mjs"), "a");
fs.writeFileSync(path.join(repoDir, "r.txt"), "r");
fs.symlinkSync(path.join(outside, "secret"), path.join(wt, "cred"));
fs.symlinkSync(outside, path.join(wt, "outdir"));
fs.symlinkSync(path.join(wt, "src", "a.mjs"), path.join(wt, "inner"));
fs.symlinkSync(path.join(repoDir, "r.txt"), path.join(wt, "torepo"));
const runCtx = (rp = realpath) => ({ worktree: wt, repo: repoDir, state: path.join(rr, "state"), home, commands: {}, checks: {}, realpath: rp, readable: [] });
const catOf = (w, ctx) => ask("implementer", bash(`cat ${w}`), ctx).decision;

test("readable: a worktree symlink to a file outside every readable directory is not approved (AC-1)", () => {
  assert.notEqual(catOf(path.join(wt, "cred"), runCtx()), "approve");
  assert.notEqual(ask("implementer", read(path.join(wt, "cred")), runCtx()).decision, "approve");
});

test("readable: a symlink to a file in the worktree or repository stays readable (AC-2)", () => {
  assert.equal(catOf(path.join(wt, "inner"), runCtx()), "approve");
  assert.equal(catOf(path.join(wt, "torepo"), runCtx()), "approve");
});

test("readable: `link/../x` is resolved physically (AC-3)", () => {
  assert.notEqual(catOf(`${wt}/outdir/../outside/x`, runCtx()), "approve");
  assert.notEqual(catOf("outdir/../outside/x", runCtx()), "approve");
  assert.equal(catOf("src/../src/a.mjs", { ...runCtx(), cwd: wt }), "approve");
});

test("readable: a missing path and a glob stay readable; without realpath the check is lexical (AC-4)", () => {
  assert.equal(catOf(path.join(wt, "missing.txt"), runCtx()), "approve");
  assert.equal(catOf(path.join(wt, "src", "*.mjs"), runCtx()), "approve");
  const lexical = runCtx(undefined);
  delete lexical.realpath;
  assert.equal(catOf(path.join(wt, "cred"), lexical), "approve");
});

test("readable: root real paths are looked up once per realpath function (AC-5)", () => {
  const seen = [];
  const counting = (p) => (seen.push(p), realpath(p));
  const ctx = runCtx(counting);
  catOf(path.join(wt, "inner"), ctx);
  const first = seen.filter((p) => [wt, repoDir].includes(p)).length;
  seen.length = 0;
  catOf(path.join(wt, "inner"), ctx);
  catOf(path.join(wt, "src", "a.mjs"), ctx);
  assert.ok(first >= 1);
  assert.equal(seen.filter((p) => [wt, repoDir].includes(p)).length, 0);
});

// Review findings: a symlinked state directory, options that follow links, and glob words that name a link.
const globOf = globOrNull;
const stateReal = path.join(rr, "state-real");
const stateLink = path.join(rr, "state-link");
fs.mkdirSync(path.join(stateReal, "checkouts", "run"), { recursive: true });
fs.symlinkSync(path.join(outside, "secret"), path.join(stateReal, "checkouts", "run", "cred"));
fs.writeFileSync(path.join(stateReal, "ok.txt"), "ok");
fs.symlinkSync(stateReal, stateLink);

test("readable: a link under a symlinked state directory is checked by its real path (review 1)", () => {
  const ctx = { ...runCtx(), state: stateLink };
  assert.notEqual(catOf(path.join(stateReal, "checkouts", "run", "cred"), ctx), "approve");
  assert.notEqual(catOf(path.join(stateLink, "checkouts", "run", "cred"), ctx), "approve");
  assert.equal(catOf(path.join(stateReal, "ok.txt"), ctx), "approve");
  assert.equal(catOf(path.join(stateLink, "ok.txt"), ctx), "approve");
});

test("readable: options that follow links inside a named directory are not plain reads (review 2)", () => {
  const ctx = { ...runCtx(), cwd: wt };
  for (const c of ["rg -L foo .", "rg --follow foo .", "grep -R foo .", "grep --dereference-recursive foo .", "diff -r . src"]) {
    assert.notEqual(ask("implementer", bash(c), ctx).decision, "approve", c);
  }
  assert.equal(ask("implementer", bash("grep -rn a src"), ctx).decision, "approve");
});

test("readable: a glob word that matches a link is checked per match (review 3)", () => {
  const ctx = { ...runCtx(), glob: globOf };
  assert.notEqual(catOf(`${wt}/cre?`, ctx), "approve");
  assert.notEqual(catOf(`${wt}/outdi?/secret`, ctx), "approve");
  assert.notEqual(catOf(`${wt}/*`, ctx), "approve");
  assert.equal(catOf(`${wt}/src/*.mjs`, ctx), "approve");
  assert.equal(catOf(`${wt}/nothing-*`, ctx), "approve");
  assert.equal(catOf(`${wt}/inn?r`, ctx), "approve");
});
