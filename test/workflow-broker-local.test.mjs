// Broker rules for in-worktree commands that real requests still waited on: `cd ..` back inside the worktree,
// the sed script word, `$PWD` after a `cd`, and the read programs sleep, uniq, cmp, md5 and jq.
import assert from "node:assert/strict";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";

const ctx = { worktree: "/r/.worktrees/issue-1", repo: "/r", home: "/h", kit: ["/h/.claude/skills"], commands: { test: "npm test", setup: "npm ci" }, unattended: false };
const bash = (command) => ({ id: "p1", provider: "claude", name: "Bash", kind: "tool", input: { command } });
const d = (cmd, role = "implementer", extra = {}) => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), grants: [], request: bash(cmd), ctx: { ...ctx, ...extra } });
const approved = (cmds, role) => { for (const c of cmds) assert.equal(d(c, role).decision, "approve", c); };
const notApproved = (cmds, role) => { for (const c of cmds) assert.notEqual(d(c, role).decision, "approve", c); };

test("broker: cd back inside the worktree does not leave it (AC-1)", () => {
  approved([
    "cd .apm/tmp/w && md5 -q a.png b.png && cmp a.png b.png; cd ../../..",
    "cd .apm/tmp/w && md5 -q a.png b.png && cd ../../..",
    "cd docs && ls; cd ..",
    "cd docs && cd .. && cp a.md b.md",
  ]);
  notApproved([
    "cd .apm/tmp && cd ../../.. && rm -rf x",
    "cd .. && rm -rf x",
    "cd .apm && cd ../.. && rm -rf x",
    "cd x | cd ..; rm -rf y",
    "cd docs; cd -",
    "cd docs && cd - && rm -rf x",
    "cd docs && cd .. && cd .. && rm -rf x",
    "cd .apm/tmp && cd ../../.git && rm -rf hooks",
    "cd $X && cd .. && rm -rf x",
    "cd docs && cd ../../.. && rm -rf x",
  ]);
  // A `cd` can fail (a file, a missing directory) and the shell then stays where it was: after a `;` the directory is
  // either one, so a later `cd ..` may leave the worktree.
  notApproved([
    "cd README.md; cd ..; rm -rf sibling",
    "cd README.md; rm -rf \"$PWD/..\"",
    "cd docs; cd ..; echo x > ../out.txt",
    "case b in a) cd src;; b) cd ..;; esac; rm -rf sibling",
    "cd old new && rm -rf src",
    "cd old new; rm -rf src",
  ]);
  approved(["cd docs; cat a.md", "cd docs && cd .. && rm -rf x.txt", "cd docs; ls; cd .."]);
  // The write after `cd ..` back to the root still counts as in the tree, and a write after leaving does not.
  assert.equal(d("cd docs && cd .. && echo x > a.md").decision, "approve");
  assert.notEqual(d("cd docs && cd ../.. && echo x > a.md").decision, "approve");
});

test("broker: a sed script word is not a path, and a double-quoted script with an escaped $ is text (AC-2)", () => {
  approved([
    "sed -i '' '/^export function x/d' f.mjs",
    "sed -i '' '/a/,/b/d' .apm/tmp/pr.md",
    `sed -i '' "843s|\\$('#a')|\\$('#b')|" docs/x.html`,
    "sed -i '' -e '/a/d' -e '/b/d' f.mjs",
    "sed -i '' '76a\\\ntext here' docs/x.md",
    "sed -i '' '/a/{s/x/y/;d}' f.mjs",
    "sed -i '' 's/x/y/g' f.mjs",
    "sed -i .bak 's/a/b/' f.mjs",
    "sed -i.bak 's/a/b/' f.mjs",
    "sed -Ei '' 's/a|b/c/' f.mjs",
    "sed -i '' 's/[0-9]*$//' f.mjs",
    "sed -i '' 's/[[:space:]]*$//' f.mjs",
    "sed -i '' '/^[^#]/d' f.mjs",
  ]);
  notApproved([
    "sed -i '' '/a/w /etc/hosts' f.mjs",
    "sed -i '' 's/a/b/w /etc/hosts' f.mjs",
    "sed -i '' 's/a/b/e' f.mjs",
    "sed -i '' '1e rm -rf x' f.mjs",
    "sed -i '' '1r /etc/passwd' f.mjs",
    "sed -i '' 'R /etc/passwd' f.mjs",
    "sed -i '' 'W /etc/x' f.mjs",
    "sed -i '' -f /etc/x f.mjs",
    "sed -i '' 's/[/]/x/;w /etc/hosts' f.mjs",
    "sed -i '' 's/[[:alpha:]/]/x/;w /etc/hosts' f.mjs",
    "sed -i '' 's/[a/x/' f.mjs",
    // macOS sed takes the word after a bare -i as the backup suffix; an option outside the list is not judged by its script.
    "sed -i p 'w ../other/file' f.mjs",
    "sed -Ei 's/a/b/w ../outside' f.mjs",
    "sed -i '' -l 's/a/b/w ../outside' f.mjs",
    "sed --posix -i '' 's/a/b/w ../outside' f.mjs",
    "sed --in-place=x 's/a/b/w ../outside' f.mjs",
    "sed -i '/x/*' 's/a/b/' f.mjs",
    "sed -i '' -- 's/a/b/w ../outside' f.mjs",
    "sed -i '' '/a/d' /etc/hosts",
    "sed -i '' '/a/d' ../x",
    "sed -i '' '/a/d' .git/config",
    "sed -i '' \"s/a/$(echo b)/\" f.mjs",
    "sed -i '' \"s/a/$HOME/\" f.mjs",
  ]);
});

test("broker: sed -i with no suffix reads as script and files, guarded against the BSD reading (#1194)", () => {
  approved([
    "sed -i 's/a/b/' docs/x.md",
    "sed -i -e 's/a/b/' f.mjs",
    "sed -i 's/a/b/' f.mjs g.mjs",
    "sed -i '/a/d' workflow/lib/x.mjs",
    "sed -i 's/a/b/' scripts/run.sh",
  ]);
  notApproved([
    "sed -i 's/a/b/' /etc/hosts",
    "sed -i 's/a/b/' ../x",
    "sed -i 's/a/b/' .git/config",
    "sed -i 's/a/b/' 'w ../x' f",
    "sed -i 's/a/b/' 'sxaxbxw../y' f",
    "sed -i 's/a/b/' 'w../y' f",
    "sed -i 's/a/b/' 'w/etc/y' f",
    "sed -i 's/a/b/' 'e touch x' f",
    "sed -i 's/a/b/' '1w ../y' f",
    "sed -i 's/a/b/' 'd;w ../y' f",
    "sed -i 's/a/b/w ../x' f",
    // The BSD reading: a first file word `w.git` writes into .git, in any case.
    "sed -i 's/a/b/' w.git f",
    "sed -i 's/a/b/' w.GIT/x f",
    "sed -i 's/a/b/' 'w .git/x' f",
    // The BSD reading: the script word is the backup suffix, so `..` in it leaves the worktree.
    "sed -i 's/../../g' p f",
    "sed -i 's,../..,x,' p f",
    // The BSD reading: a later -e value is a file.
    "sed -i -e p -e '/x/d' f",
    "sed -i -e p -n f",
    "sed -e p -i -e 's/a/b/' f",
    "sed -i 's/a/b/'",
    "sed -i 's/a/b/' -n f",
    "sed -e 'p' -i 's/a/b/' f",
    "sed -i -e 'p' -e 'w ../x' f",
  ]);
});

test("broker: chmod with a plain mode on worktree files is local (#1194)", () => {
  approved(["chmod +x scripts/x.sh", "chmod -x f", "chmod u+x f", "chmod 755 f", "chmod 0644 f g"], "implementer");
  notApproved([
    "chmod -R +x dir",
    "chmod 4755 f",
    "chmod 2755 f",
    "chmod 1777 f",
    "chmod +x ../f",
    "chmod +x .git/hooks/x",
    "chmod +x /etc/x",
    "chmod a+w f",
    "chmod g+s f",
    "chmod +x",
    "chmod +x -R f",
    "chmod --reference=a f",
  ]);
});

test("broker: $PWD follows the tracked directory after a cd (AC-3)", () => {
  // `ln -s` is the rule tree-link, which reads the disk: every path is real, and none is a directory.
  const disk = { realpath: (p) => p, isDir: () => false };
  for (const c of ['ln -s "$PWD/node_modules" .apm/tmp/base/node_modules; cd .apm/tmp/base && ls; cd ../../..', 'ln -s "$PWD/node_modules" .apm/tmp/base/node_modules']) {
    assert.equal(d(c, "implementer", disk).decision, "approve", c);
  }
  // After a cd outside the worktree, `$PWD` is not the worktree.
  for (const c of ['cd /tmp && ln -s "$PWD/node_modules" .apm/tmp/base/node_modules', 'cd .. && ln -s "$PWD/node_modules" x', 'cd docs; cd -; ln -s "$PWD/x" y', 'cd docs | ln -s "$PWD/x" y']) {
    assert.notEqual(d(c, "implementer", disk).decision, "approve", c);
  }
});

test("broker: sleep, uniq, cmp, md5 and a narrow jq are reads for every role (AC-4)", () => {
  const reads = ["sleep 45", "sleep 0.5", "uniq -c", "sort a.txt | uniq -c", "uniq -c a.txt", "cmp -s a b", "cmp a.png b.png", "md5 -q a", "md5 a.png b.png",
    "jq -r '.x' a.json", "jq -c '.items[] | .name' a.json", "jq --arg v 1 '.[$v]' a.json", `jq ".x" a.json`, "jq -n '1+1'"];
  for (const role of ["implementer", "verifier", "reviewer", "supervisor"]) approved(reads, role);
  notApproved([
    "uniq a b", "uniq a.txt out.txt", "uniq -f 1 a",
    "jq env", "jq '$ENV' a.json", "jq 'env.HOME' a.json", "jq '$__prog_args' a.json", "jq --rawfile x f .", "jq -f p.jq", "jq -L d .", "jq 'import \"a\" as a; .' a.json",
    "jq 'input_filename' a.json", "jq --slurpfile x f . a.json", "jq . /etc/hosts", "jq --from-file p.jq a.json",
    "sleep $X", "cmp a /etc/hosts", "md5 /etc/hosts", "sleep 1 && rm -rf x",
  ], "verifier");
  approved([
    "gh pr checks 885 2>&1 | awk '{print $2}' | sort | uniq -c",
    "sleep 45; apm-flow status 2>&1 | sed -n '/Queued/,/Paused/p'",
  ], "supervisor");
});

test("broker: [ ... ] in a for loop and in a $(...) assignment (AC-5)", () => {
  approved([
    'for f in a.md b.md; do [ -f "$f" ] && echo yes; done',
    'for f in a.md b.md; do [ -f "$f" ] || echo missing; done',
    'X=$([ -f a.md ] && echo yes); echo done',
  ]);
});

test("broker: forms that still wait for the maintainer (AC-6)", () => {
  const outside = ["node /elsewhere/x.mjs", "cat /tmp/x.json", "jq -r '.x' /tmp/x.json", "apm-flow engine asks --json > /tmp/asks.json"];
  for (const c of outside) assert.notEqual(d(c).decision, "approve", c);
  for (const c of ["jq -r '.x' /tmp/x.json", "apm-flow engine asks --json > /tmp/asks.json"]) assert.notEqual(d(c, "supervisor", { worktree: undefined }).decision, "approve", c);
});
