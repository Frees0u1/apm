// The engine state directory is read and written only through the state interface (workflow/lib/engine/state/): the files
// backend is the one place that builds a path under it. Anywhere else, an fs call (or readJson/writeJson/atomicWrite)
// whose path argument is built from the state directory is a second reader in the making: take the accessor from the
// state (`stateOf(dir).doc(name)`, `state.runs`, ...) instead. A path is built from the state directory when it
//   - is `stateDir(...)` or a `stateDir` binding, or
//   - joins a `dir` binding with a segment of the files backend's layout (runs, events.jsonl, usage.json, ...), or
//   - holds a segment only the state directory has (events.jsonl, quota-rejections.json, repo-base.json, ...).
// A generic name such as queue.json or version.json on its own (a worktree or fixture file) does not match.
// Worktree, outbox (.apm/outbox), .apm/tmp and .git paths do not match. Syntactic: it follows the names, not the values.
const FS_CALL = /^(readFileSync|writeFileSync|appendFileSync|readdirSync|existsSync|statSync|lstatSync|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync|openSync|utimesSync|readFile|writeFile|appendFile|readdir|stat|mkdir|rm|unlink|rename|access)$/;
const STATE_JSON = new Set(["readJson", "writeJson", "atomicWrite"]);
const ROOT = /^(dir|stateDir)$/;
// Names only the state directory has.
const DISTINCT = new Set(["events.jsonl", "events.1.jsonl", "engine.lease", "quota-rejections.json", "merge-queue.json", "repo-base.json", "blocked-seen.json", "merge-lock.json", "implementers", "agents.md"]);
// The rest of the files backend's layout (files.mjs): meaningful only under a `dir` / `stateDir` root.
const LAYOUT = new Set(["runs", "events", "signals", "decisions", "reviews", "checkouts", "projects", "engine.json", "queue.json", "stalls.json", "merges.json", "snapshot.json", "health.json", "drops.json", "works.json", "watch.json", "narrative.json", "supervisor-outbox.json","usage.json", "preflight.json", "cleanup.json", "state.json"]);
const MESSAGE =
  "State directory access: engine state is read and written only through the state interface (stateOf(dir).doc(name), state.runs, ...), in workflow/lib/engine/state/. Only the files backend builds a path under the state directory.";

const segments = (s) => String(s).split(/[/\\]/);
const isRoot = (n) => (n.type === "Identifier" && ROOT.test(n.name)) || (n.type === "CallExpression" && n.callee.type === "Identifier" && n.callee.name === "stateDir");
const literalOf = (n) => (n.type === "Literal" && typeof n.value === "string" ? [n.value] : n.type === "TemplateLiteral" ? n.quasis.map((q) => q.value.cooked ?? "") : []);

// Does an expression build a path from the state directory?
function fromState(node, rooted = false) {
  if (!node) return false;
  switch (node.type) {
    case "Identifier": return node.name === "stateDir";
    case "Literal":
    case "TemplateLiteral": {
      const segs = literalOf(node).flatMap(segments);
      const under = rooted || (node.type === "TemplateLiteral" && node.expressions.some(isRoot));
      return segs.some((s) => DISTINCT.has(s) || (under && LAYOUT.has(s))) || (node.type === "TemplateLiteral" && node.expressions.some((e) => fromState(e)));
    }
    case "CallExpression": {
      const c = node.callee;
      if (c.type === "Identifier" && c.name === "stateDir") return true;
      const join = (c.type === "MemberExpression" && c.property.name === "join") || (c.type === "Identifier" && c.name === "join");
      if (!join) return false;
      const root = node.arguments.length > 0 && isRoot(node.arguments[0]);
      return node.arguments.some((a) => fromState(a, root));
    }
    case "BinaryExpression": return fromState(node.left, rooted) || fromState(node.right, rooted);
    default: return false;
  }
}

export default {
  meta: { type: "problem", schema: [], messages: { stateFs: MESSAGE } },
  create: (context) => ({
    CallExpression: (node) => {
      const c = node.callee;
      const name = c.type === "Identifier" ? c.name : c.type === "MemberExpression" ? c.property.name : null;
      if (!name) return;
      // `fs.readFileSync(...)`, a named import `readFileSync(...)` and `readJson`/`writeJson`/`atomicWrite`.
      if (!FS_CALL.test(name) && !(c.type === "Identifier" && STATE_JSON.has(name))) return;
      if (node.arguments.some((a) => fromState(a))) context.report({ node, messageId: "stateFs" });
    },
  }),
};
