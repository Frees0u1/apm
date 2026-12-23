// A `.catch` callback that only returns a fallback (`null`, `undefined`, `void 0`, `[]` or `{}`) hides the failure
// the same way an empty catch does. Handle the error, or say why it is ignored with `ignore("why", e)` from
// shared/ignore.mjs before the same fallback. A named handler (`.catch(handler)`) is not checked. This is a rule of its
// own, apart from `apm/no-silent-catch`: bulk suppressions count per file and rule ID.
const MESSAGE =
  '.catch only returns a fallback: handle the error, or call ignore("why", e) from shared/ignore.mjs before the fallback.';

// `x as T`, `x satisfies T` and `<T>x` only change the type, so look through them.
const unwrap = (node) => (node && ["TSAsExpression", "TSSatisfiesExpression", "TSTypeAssertion"].includes(node.type) ? unwrap(node.expression) : node);

const isFallback = (raw) => {
  const node = unwrap(raw);
  return (
    node != null &&
    ((node.type === "Literal" && node.value === null && node.raw === "null") ||
      (node.type === "Identifier" && node.name === "undefined") ||
      (node.type === "UnaryExpression" && node.operator === "void" && node.argument.type === "Literal") ||
      (node.type === "ArrayExpression" && node.elements.length === 0) ||
      (node.type === "ObjectExpression" && node.properties.length === 0))
  );
};

const onlyFallback = (fn) => {
  if (fn.body.type !== "BlockStatement") return isFallback(fn.body);
  const [only, ...rest] = fn.body.body;
  // A bare `return;` gives `undefined`, the same fallback.
  return rest.length === 0 && only?.type === "ReturnStatement" && (only.argument === null || isFallback(only.argument));
};

export default {
  meta: { type: "problem", schema: [], messages: { fallbackCatch: MESSAGE } },
  create: (context) => ({
    CallExpression: (node) => {
      const { callee, arguments: args } = node;
      if (callee.type !== "MemberExpression" || callee.computed || callee.property.name !== "catch") return;
      const [fn] = args;
      if (args.length !== 1 || (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression")) return;
      if (onlyFallback(fn)) context.report({ node: fn, messageId: "fallbackCatch" });
    },
  }),
};
