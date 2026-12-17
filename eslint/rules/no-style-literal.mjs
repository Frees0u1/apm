// A radius, font size, line height, gap, padding or margin in client/ comes from client/tokens.ts (space, radius, type).
// A literal other than 0 is reported in an object property or a JSX prop with one of these names, also inside a branch
// of a conditional, a logical expression, a leading minus and `+` or `-` arithmetic (`space[2] + 2`). A ratio such as
// `size / 2` is not arithmetic of this kind and passes. A value that has a reason to be off the scale keeps its
// literal with `// eslint-disable-line apm/no-style-literal -- <reason>`.
const NAME = /^(border(Top|Bottom)?(Left|Right|Start|End)?Radius|fontSize|lineHeight|gap|rowGap|columnGap|(padding|margin)(Top|Bottom|Left|Right|Start|End|Horizontal|Vertical)?)$/;

const MESSAGE =
  "Style literal {{value}} for {{name}}: use space, radius or type from client/tokens.ts, or add `// eslint-disable-line apm/no-style-literal -- <reason>`.";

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
