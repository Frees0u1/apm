// Plain assignments the broker follows, and the URL words of a skill script's line.
import assert from "node:assert/strict";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { fileUrlInTree, isUrlWord } from "../workflow/lib/broker-vars.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";

const wt = "/h/.paseo/worktrees/x/agent-issue-1";
const ctx = { worktree: wt, repo: "/r", home: "/h", kit: ["/h/.claude/skills", "/h/.agents/skills"], realpath: (p) => p, defaultBranch: "main" };
const bash = (command) => ({ id: "p1", provider: "claude", name: "Bash", kind: "tool", input: { command } });
const d = (command, role = "implementer") => decide({ run: { role, provider: "claude" }, policy: rolePolicy({}, role), request: bash(command), ctx });
const SKILL = "oil-motion-effect/scripts/motion_check.mjs";

test("broker: the motion check with its script path and page in variables needs no answer", () => {
  for (const base of ["~/.claude/skills", "~/.agents/skills", "/h/.agents/skills"]) {
    for (const cmd of [
      `M=${base}/${SKILL}; B="file://$PWD/.apm/tmp/after/index.html"; node $M "$B" --out .apm/tmp/audit`,
      `M=${base}/${SKILL}\nB="file://$PWD/.apm/tmp/after/index.html?theme=light"\nnode "$M" "$B" --out .apm/tmp/audit/after-1 --viewport 390x844`,
      `M="${base.replace("~", "/h")}/${SKILL}"; D=$(ls -d .apm/tmp/shots-build-* | head -1); A="file://$PWD/$D/index.html"; node $M "$A" --out .apm/tmp/x`,
      `B="file://$PWD/.apm/tmp/a b/index.html"; node ${base}/${SKILL} "$B" --out .apm/tmp/x`,
    ]) {
      const r = d(cmd);
      assert.equal(r.decision, "approve", cmd);
      assert.match(r.rule, /local-command/, cmd);
    }
  }
  // The direct form, and a read role decides the variable form as it decides the direct form.
  assert.equal(d(`node ~/.claude/skills/${SKILL} "file://$PWD/.apm/tmp/x/index.html?theme=light" --out .apm/tmp/m`).decision, "approve");
  for (const role of ["verifier", "planner"]) {
    const direct = d(`node ~/.claude/skills/${SKILL} --out .apm/tmp/m`, role);
    const viaVar = d(`M=~/.claude/skills/${SKILL}; node $M --out .apm/tmp/m`, role);
    assert.equal(viaVar.decision, direct.decision, role);
    assert.match(viaVar.rule, /skill-script/, role);
  }
});

test("broker: a skill script's target is a page in the worktree, never a network or outside URL", () => {
  const s = `~/.claude/skills/${SKILL}`;
  for (const url of ["https://example.com/", "http://localhost:3000/", "data:text/html,x", "file:///etc/hosts", `file://${wt}/../x/index.html`,
    `file://${wt}/%2e%2e/x`, `file://${wt}/.git/config`, "file://host/a", "javascript:alert(1)", `--url=https://example.com`]) {
    assert.notEqual(d(`node ${s} "${url}" --out .apm/tmp/m`).decision, "approve", url);
  }
  assert.notEqual(d(`B="file:///etc/hosts"; node ${s} "$B"`).decision, "approve");
  assert.notEqual(d(`B="https://example.com"; node ${s} "$B"`).decision, "approve");
  assert.equal(fileUrlInTree(`file://${wt}/.apm/tmp/a%20b/i.html?x=1#h`, wt), true);
  assert.equal(fileUrlInTree(`file://${wt}`, wt), false);
});

test("broker: isUrlWord needs // or a scheme used without it; a text word with a colon is no URL (#2807)", () => {
  for (const w of ["expand: hi", "cc:x", "f88559d74-expand: click [a]", "C:\\x", "c: hi", "--label=a:b", "key=x: y", "12:30"]) assert.equal(isUrlWord(w), false, w);
  for (const w of ["http://a", "HTTPS://a", "ws://a", "data:text/html,x", "javascript:alert(1)", "File:x", "mailto:a@b", "view-source:http://a", "http:example.com", "go: javascript:alert(1)", "goto:http:evil.example", "go: https:\\\\evil.example", "--url:javascript:alert(1)", "--x.y=javascript:x", "a.b=data:x",
    "chrome:settings", "devtools:x", "chrome-extension:x", "chrome-untrusted:x", "https:\\\\example.com", "wss:a", "--url=https://a", "key=data:x",
    "go: https://a", "c: https://a", "\tjava\nscript:x", "\u0001 data:x"]) assert.equal(isUrlWord(w), true, w);
});

test("broker: an assignment is followed only when it is safe", () => {
  const s = `~/.claude/skills/${SKILL}`;
  for (const cmd of [
    `PATH=/tmp/x; node ${s} --out .apm/tmp/m`, "NODE_OPTIONS=--require=/tmp/x.js; node .apm/tmp/a.mjs", "GIT_SSH_COMMAND=/tmp/x; git push origin HEAD",
    `export M=${s}; node $M --out .apm/tmp/m`, `set -a; M=${s}; node $M --out .apm/tmp/m`, `M=${s}; cd /tmp; node $M --out .apm/tmp/m`,
    "X=/etc/x; rm -rf \"$X\"", "X=/etc/x; cat $X > .apm/tmp/o", "X=\"a b\"; rm -rf $X", "X='.apm/tmp/*'; rm -rf $X", "X=\"~/x\"; rm -rf \"$X\"",
    "X=.apm/tmp/x; read X; rm -rf \"$X\"", "X=.apm/tmp/x & rm -rf \"$X\"", "X=$HOME; rm -rf \"$X\"", "X=.apm/tmp/x; X+=/../..; rm -rf \"$X\"",
  ]) assert.notEqual(d(cmd).decision, "approve", cmd);
  // A plain data variable inside the worktree is followed.
  assert.equal(d('X=.apm/tmp/x; rm -rf "$X"').decision, "approve");
  assert.equal(d('X=.apm/tmp/x; rm -rf $X').decision, "approve");
  // Tier 0 reads the written-out words.
  assert.equal(d("X=.apm/tmp/x; gh pr merge 5").decision, "deny");
  assert.equal(d("K=~/.config/apm/key; cat $K").rule, "invariant:credentials");
});

test("broker: a followed assignment never hides what the shell really runs", () => {
  const s = `~/.claude/skills/${SKILL}`;
  const notApproved = (list, role = "implementer") => { for (const cmd of list) assert.notEqual(d(cmd, role).decision, "approve", cmd); };
  // A variable that is not written in (gh and git take no paths) keeps the line waiting; Tier 0 and the deny rules never see a hidden word.
  notApproved(["A=-XPUT; B=repos/o/r/pulls/5/merge; gh api $A $B", "B=main; git push origin \"HEAD:$B\"", "C=\"fetch('https://example.com/')\"; node -e $C"]);
  notApproved(["A=-XPUT; B=repos/o/r/pulls/5/merge; gh api $A $B"], "verifier");
  // A variable assigned in a branch that may not run, twice, in the same part, in a comment, with a quoted name, or a special name.
  notApproved(["X=/out/x; test -f nope && X=.apm/tmp/x; rm -rf \"$X\"", "X=/out/x; X=.apm/tmp/x; rm -rf \"$X\"", "A=.apm/tmp/x; A=/out B=$A/x; rm -rf \"$B\"",
    "X=/out/x; \"X=.apm/tmp/x\"; rm -rf \"$X\"", "X=/out/x; ls # ; X=.apm/tmp/x\nrm -rf \"$X\"", "PWD=/out/x; X=\"$PWD/y\"; rm -rf \"$X\"", "_=.apm/tmp/x; rm -rf \"$_\"",
    "NODE_PATH=/out/x; node .apm/tmp/a.cjs", "TMPDIR=/out/x; node .apm/tmp/a.cjs",
    "X=1; case $X in 2) Y=/out/x;; *) Y=.apm/tmp/y;; esac; rm -rf \"$Y\"", "X=.apm/tmp/x; printf -vX '\\057out\\057x'; rm -rf \"$X\""]);
  // A `$name` the shell does not expand, and a zsh modifier or subscript.
  notApproved(["w=1,; sed -n '$w/out/p' README.md", "w=1,; sed -n \"\\$w/out/p\" README.md", "X=$PWD/.apm; rm -rf \"$X:h:h\"", "X=$PWD/.apm; rm -rf \"$X[1,5]\"", "X='$PWD/y'; rm -rf \"$X\""]);
  // A URL after an option that ends in c or e, with a leading space or a tab inside the scheme.
  notApproved([`node ${s} -e https://example.com/`, `node ${s} -c https://example.com/`, `node ${s} --command https://example.com/`, `node ${s} " https://example.com/"`,
    `node ${s} "ht\ttps://example.com/"`, `node ${s} --url=" https://example.com/"`]);
  assert.equal(d(`node ${s} -e "file://$PWD/.apm/tmp/x/index.html"`).decision, "approve");
  // The safe forms still work.
  assert.equal(d('A=.apm/tmp/x; B="$A/y"; rm -rf "$B"').decision, "approve");
});
