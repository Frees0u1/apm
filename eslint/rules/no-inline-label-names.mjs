// Label names have one helper: labelNames in shared/queue-order.mjs. Reported: `.map(cb)` on `X.labels`, `X?.labels`,
// `(X.labels || [])` or `(X?.labels ?? [])`, when `cb` returns only the label name: `l.name`, `l?.name`, `l.name ?? l`,
// or `typeof l === "string" ? l : l.name`. Any other map over labels (a pair, an object) passes.
const MESSAGE = "Inline label names: use labelNames(item) from shared/queue-order.mjs instead of .labels.map(l => l.name).";

const unwrap = (n) => (n?.type === "ChainExpression" ? n.expression : n);

// `X.labels` or `X?.labels`.
const isLabels = (n) => {
  const m = unwrap(n);
  return m?.type === "MemberExpression" && !m.computed && m.property.name === "labels";
};

// `X.labels`, or `(X.labels || [])` / `(X.labels ?? [])`.
const isLabelsSource = (n) => {
  const s = unwrap(n);
  if (isLabels(s)) return true;
  return s?.type === "LogicalExpression" && (s.operator === "||" || s.operator === "??") && isLabels(s.left) && s.right.type === "ArrayExpression" && s.right.elements.length === 0;
};

const isParamName = (n, param) => n?.type === "Identifier" && n.name === param;
// `l.name` or `l?.name`.
const isNameOf = (n, param) => {
  const m = unwrap(n);
  return m?.type === "MemberExpression" && !m.computed && m.property.name === "name" && isParamName(unwrap(m.object), param);
};

// Whether the callback body returns only the label's name.
const returnsName = (body, param) => {
  if (isNameOf(body, param)) return true;
  if (body.type === "LogicalExpression" && body.operator === "??") return isNameOf(body.left, param) && isParamName(body.right, param);
  if (body.type === "ConditionalExpression") {
    const t = body.test;
    const stringTest =
      t.type === "BinaryExpression" && t.operator === "===" && t.left.type === "UnaryExpression" && t.left.operator === "typeof" && isParamName(t.left.argument, param) && t.right.value === "string";
    return stringTest && isParamName(body.consequent, param) && isNameOf(body.alternate, param);
  }
  return false;
};

export default {
  meta: { type: "suggestion", schema: [], messages: { inline: MESSAGE } },
  create: (context) => ({
    CallExpression: (node) => {
      const c = node.callee;
      if (c.type !== "MemberExpression" || c.computed || c.property.name !== "map" || node.arguments.length !== 1 || !isLabelsSource(c.object)) return;
      const cb = node.arguments[0];
      if (cb.type !== "ArrowFunctionExpression" && cb.type !== "FunctionExpression") return;
      const param = cb.params[0];
      if (cb.params.length !== 1 || param.type !== "Identifier") return;
      let body = cb.body;
      if (body.type === "BlockStatement") {
        if (body.body.length !== 1 || body.body[0].type !== "ReturnStatement" || !body.body[0].argument) return;
        body = body.body[0].argument;
      }
      if (returnsName(body, param.name)) context.report({ node, messageId: "inline" });
    },
  }),
};
