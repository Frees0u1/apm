// A temp directory made with mkdtemp / mkdtempSync is removed on every path, also when a step after it throws. The
// one accepted shape: the directory is bound to a name, and the very next statement is a `try` whose `finally` removes
// that name (rm, rmSync, rmdir, rmdirSync). Code between the mkdtemp line and the `try` can throw and leave the
// directory behind, so it must move inside the `try`. Wrappers around the call (`await`, `realpathSync(...)`) are fine.
const MKDTEMP = new Set(["mkdtemp", "mkdtempSync"]);
const RM = new Set(["rm", "rmSync", "rmdir", "rmdirSync"]);
const MESSAGE =
  "Temp directory without cleanup: bind it to a name and make the next statement `try { … } finally { fs.rmSync(dir, { recursive: true, force: true }); }`.";

const calleeName = (c) =>
  c.type === "Identifier" ? c.name : c.type === "MemberExpression" && !c.computed && c.property.type === "Identifier" ? c.property.name : null;

// Does the subtree hold a remove call whose first argument is `name`?
function removes(node, name) {
  if (!node || typeof node.type !== "string") return false;
  if (node.type === "CallExpression" && RM.has(calleeName(node.callee)) && node.arguments[0]?.type === "Identifier" && node.arguments[0].name === name) return true;
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    const kids = Array.isArray(value) ? value : [value];
    if (kids.some((k) => k && typeof k === "object" && removes(k, name))) return true;
  }
  return false;
}

// The declarator that binds the call's result, through `await` and wrapping calls such as realpathSync(mkdtempSync(...)).
function declaratorOf(call) {
  let node = call;
  while (node.parent && (node.parent.type === "AwaitExpression" || (node.parent.type === "CallExpression" && node.parent.arguments.includes(node)))) node = node.parent;
  const d = node.parent;
  return d?.type === "VariableDeclarator" && d.init === node && d.id.type === "Identifier" ? d : null;
}

function cleanedUp(call) {
  const d = declaratorOf(call);
  const decl = d?.parent;
  const body = decl?.parent?.body;
  if (!Array.isArray(body)) return false;
  const next = body[body.indexOf(decl) + 1];
  return next?.type === "TryStatement" && removes(next.finalizer, d.id.name);
}

export default {
  meta: { type: "problem", schema: [], messages: { tempDir: MESSAGE } },
  create: (context) => ({
    CallExpression: (node) => {
      if (MKDTEMP.has(calleeName(node.callee)) && !cleanedUp(node)) context.report({ node, messageId: "tempDir" });
    },
  }),
};
