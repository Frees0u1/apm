// Plain assignments the broker follows, and the URL words of a skill script's line.
import assert from "node:assert/strict";
import test from "node:test";
import { decide } from "../workflow/lib/broker.mjs";
import { fileUrlInTree } from "../workflow/lib/broker-vars.mjs";
import { rolePolicy } from "../workflow/lib/policy.mjs";

const wt = "/h/.paseo/worktrees/x/agent-issue-1";
const ctx = { worktree: wt, repo: "/r", home: "/h", kit: ["/h/.claude/skills", "/h/.agents/skills"], defaultBranch: "main" };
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
  // The direct form, and a verifier still asks.
  assert.equal(d(`node ~/.claude/skills/${SKILL} "file://$PWD/.apm/tmp/x/index.html?theme=light" --out .apm/tmp/m`).decision, "approve");
  assert.equal(d(`M=~/.claude/skills/${SKILL}; node $M --out .apm/tmp/m`, "verifier").decision, "pending");
  assert.equal(d(`M=~/.claude/skills/${SKILL}; node $M --out .apm/tmp/m`, "planner").decision, "pending");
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
