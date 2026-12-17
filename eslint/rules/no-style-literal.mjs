// A radius, font size, line height, gap, padding or margin in client/ comes from client/tokens.ts (space, radius, type).
// A literal other than 0 is reported in an object property or a JSX prop with one of these names, also inside a branch
// of a conditional, a logical expression, a leading minus, `+` or `-` arithmetic (`space[2] + 2`) and a product of a
// token and a number (`space[2] * 1.25`, `5 * 2`). A ratio such as `size / 2` or `size * ratio` passes, and so does a
// call such as `Math.max(10, x)`: the rule reads a value only where it is written. A value that has a reason to be off
// the scale keeps its literal with `// eslint-disable-line apm/no-style-literal -- <reason>`.
const NAME = new RegExp(
  "^(border(Top|Bottom|Start|End)?(Left|Right|Start|End)?Radius" +
    "|fontSize|lineHeight|gap|rowGap|columnGap" +
    "|(padding|margin)(Top|Bottom|Left|Right|Start|End|Horizontal|Vertical|(Block|Inline)(Start|End)?)?)$",
);
const TOKENS = new Set(["space", "radius", "type"]);

const MESSAGE =
  "Style literal {{value}} for {{name}}: use space, radius or type from client/tokens.ts, or add `// eslint-disable-line apm/no-style-literal -- <reason>`.";

const isNumber = (n) => n?.type === "Literal" && typeof n.value === "number";
// space[2], radius.card, type.body.fontSize
const isToken = (n) => {
  let o = n;
  while (o?.type === "MemberExpression") o = o.object;
  return o?.type === "Identifier" && TOKENS.has(o.name) && n.type === "MemberExpression";
};

function literals(node, out) {
  switch (node?.type) {
    case "Literal":
      if (typeof node.value === "number" && node.value !== 0) out.push(node);
      break;
    case "UnaryExpression":
      if (node.operator === "-" || node.operator === "+") literals(node.argument, out);
      break;
    case "ConditionalExpression":
      literals(node.consequent, out);
      literals(node.alternate, out);
      break;
    case "LogicalExpression":
      literals(node.left, out);
      literals(node.right, out);
      break;
    case "BinaryExpression":
      if (node.operator === "+" || node.operator === "-") {
        literals(node.left, out);
        literals(node.right, out);
      } else if (node.operator === "*") {
        // A number times a token, or two numbers: an off-scale value in disguise. A ratio of a variable passes.
        const { left: l, right: r } = node;
        if ((isNumber(l) && (isNumber(r) || isToken(r))) || (isNumber(r) && isToken(l))) {
          for (const n of [l, r]) if (isNumber(n) && n.value !== 0) out.push(n);
        }
      }
      break;
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      literals(node.expression, out);
      break;
  }
  return out;
}

export default {
  meta: { type: "suggestion", schema: [], messages: { literal: MESSAGE } },
  create: (context) => {
    const check = (name, value) => {
      if (!NAME.test(name)) return;
      for (const node of literals(value, [])) context.report({ node, messageId: "literal", data: { value: String(node.value), name } });
    };
    return {
      Property: (node) => {
        if (node.computed || node.kind !== "init") return;
        const name = node.key.type === "Identifier" ? node.key.name : typeof node.key.value === "string" ? node.key.value : "";
        check(name, node.value);
      },
      JSXAttribute: (node) => {
        if (node.name.type !== "JSXIdentifier" || node.value?.type !== "JSXExpressionContainer") return;
        check(node.name.name, node.value.expression);
      },
    };
  },
};
