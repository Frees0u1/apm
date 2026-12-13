// The engine state directory is read and written only through the state interface (workflow/lib/engine/state/): the files
// backend is the one place that builds a path under it. Anywhere else, an fs call (or readJson/writeJson from state.mjs)
// whose path argument is built from stateDir(...), a `dir` / `stateDir` binding or a known state file or directory name is a
// second reader in the making: take the accessor from the state (`stateOf(dir).doc(name)`, `state.runs`, ...) instead.
// Worktree, outbox (.apm/outbox), .apm/tmp and .git paths do not match. Syntactic: it follows the names, not the values.
const FS_CALL = /^(readFileSync|writeFileSync|appendFileSync|readdirSync|existsSync|statSync|lstatSync|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync|openSync|utimesSync|readFile|writeFile|appendFile|readdir|stat|mkdir|rm|unlink|rename|access)$/;
const STATE_JSON = new Set(["readJson", "writeJson"]);
const STATE_BINDING = /^stateDir$/;
// Names the files backend keeps under the state directory (its layout), as a path segment.
const STATE_NAMES = /(^|[/\\])(stalls|merges|queue|snapshot|health|usage|quota-rejections|merge-queue|repo-base|state)\.json$|(^|[/\\])(engine\.lease|merge-lock)$/;
const MESSAGE =
  "State directory access: engine state is read and written only through the state interface (stateOf(dir).doc(name), state.runs, ...), in workflow/lib/engine/state/. Only the files backend builds a path under the state directory.";

// Does an expression build a path from the state directory?
function fromState(node) {
  if (!node) return false;
  switch (node.type) {
    case "Identifier": return STATE_BINDING.test(node.name);
    case "Literal": return typeof node.value === "string" && STATE_NAMES.test(node.value);
    case "TemplateLiteral": return node.quasis.some((q) => STATE_NAMES.test(q.value.cooked ?? "")) || node.expressions.some(fromState);
    case "CallExpression": {
      const c = node.callee;
      if (c.type === "Identifier" && c.name === "stateDir") return true;
      if (c.type === "MemberExpression" && c.property.name === "join") return node.arguments.some(fromState);
      if (c.type === "Identifier" && c.name === "join") return node.arguments.some(fromState);
      return false;
    }
    case "BinaryExpression": return fromState(node.left) || fromState(node.right);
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
      const isFs = c.type === "MemberExpression" && FS_CALL.test(name);
      const isJson = c.type === "Identifier" && STATE_JSON.has(name);
      if (!isFs && !isJson) return;
      if (node.arguments.some(fromState)) context.report({ node, messageId: "stateFs" });
    },
  }),
};
