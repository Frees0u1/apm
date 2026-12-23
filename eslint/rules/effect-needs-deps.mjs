// A React effect with no dependency array runs after every render. Its work repeats, and a setter it calls can loop.
// Reported: a useEffect / useLayoutEffect call with no second argument (or a literal `undefined`).
// Exempt: the call inside `useLatest` (client/useLatest.ts), which must sync its ref after every render.
const EFFECT = /^use(Layout)?Effect$/;
const MESSAGE = "Effect without a dependency array runs after every render; list its dependencies (use `useLatest` for a latest-value ref).";

function nameOf(c) {
  if (c.type === "Identifier") return c.name;
  return c.type === "MemberExpression" && !c.computed && c.property.type === "Identifier" ? c.property.name : null;
}

const FUNCTION = new Set(["FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration"]);
const functionName = (fn) => fn.id?.name ?? (fn.parent?.type === "VariableDeclarator" && fn.parent.id.type === "Identifier" ? fn.parent.id.name : null);

function insideUseLatest(node) {
  for (let n = node.parent; n; n = n.parent) if (FUNCTION.has(n.type) && functionName(n) === "useLatest") return true;
  return false;
}

const isMissing = (arg) => !arg || (arg.type === "Identifier" && arg.name === "undefined");

export default {
  meta: { type: "problem", schema: [], messages: { deps: MESSAGE } },
  create: (context) => ({
    CallExpression: (node) => {
      if (!EFFECT.test(nameOf(node.callee) ?? "")) return;
      if (!isMissing(node.arguments[1]) || insideUseLatest(node)) return;
      context.report({ node, messageId: "deps" });
    },
  }),
};
