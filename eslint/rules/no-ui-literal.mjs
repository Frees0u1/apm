// User-visible text in client/ comes from the catalog (client/i18n/, `t("key")`), not from a literal.
// Reported: JSX text with a letter; a string or template literal with a letter as the value of a JSX prop or object
// property with a UI-text name (`title`, `label`, `placeholder`, ...), also inside a branch of a conditional or a logical
// expression; and a string or template literal of two or more words that a function returns (a `return` or an arrow body).
// Not reported: a `t("key")` call, an import or export source, an object key, an operand of a comparison or a `case`,
// and a TS literal type, because the rule reads a literal only where it is written as the value of one of these places.
// A text that has a reason to stay a literal keeps it with `// eslint-disable-line apm/no-ui-literal -- <reason>`.
const NAMES = new Set([
  "title", "label", "placeholder", "accessibilityLabel", "hint", "text", "message", "summary", "detail", "description",
  "body", "subtitle", "caption", "confirmLabel", "cancelLabel", "emptyText", "tooltip",
]);

const MESSAGE =
  "User-visible literal {{text}}: use t(\"key\") from client/i18n/, or add `// eslint-disable-line apm/no-ui-literal -- <reason>`.";

const LETTER = /\p{L}/u;
// A word has a letter; `p: :` (the text between the `${…}` parts of a template) is not text.
const words = (text) => text.trim().split(/\s+/).filter((w) => LETTER.test(w)).length;
// SVG or HTML markup that a function returns is not text for a reader.
const isMarkup = (text) => text.trim().startsWith("<");

// The text of a string or template literal; the parts between `${…}` are left out of a template.
function textOf(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral") return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join(" ");
  return null;
}

// Every literal a value can be: itself, or a branch of a conditional or a logical expression.
function literals(node, out) {
  switch (node?.type) {
    case "ConditionalExpression":
      literals(node.consequent, out);
      literals(node.alternate, out);
      break;
    case "LogicalExpression":
      literals(node.left, out);
      literals(node.right, out);
      break;
    case "TSAsExpression":
    case "TSNonNullExpression":
    case "TSSatisfiesExpression":
      literals(node.expression, out);
      break;
    default:
      if (textOf(node) !== null) out.push(node);
  }
  return out;
}

export default {
  meta: { type: "suggestion", schema: [], messages: { literal: MESSAGE } },
  create: (context) => {
    const report = (node, text) => context.report({ node, messageId: "literal", data: { text: JSON.stringify(text.trim().replace(/\s+/g, " ")) } });
    const check = (value, minWords) => {
      for (const node of literals(value, [])) {
        const text = textOf(node);
        if (words(text) >= minWords && !isMarkup(text)) report(node, text);
      }
    };
    return {
      JSXText: (node) => {
        if (LETTER.test(node.value)) report(node, node.value);
      },
      Property: (node) => {
        if (node.computed || node.kind !== "init") return;
        const name = node.key.type === "Identifier" ? node.key.name : node.key.value;
        if (NAMES.has(name)) check(node.value, 1);
      },
      JSXAttribute: (node) => {
        if (node.name.type !== "JSXIdentifier" || !NAMES.has(node.name.name) || !node.value) return;
        check(node.value.type === "JSXExpressionContainer" ? node.value.expression : node.value, 1);
      },
      ReturnStatement: (node) => check(node.argument, 2),
      ArrowFunctionExpression: (node) => {
        if (node.body.type !== "BlockStatement") check(node.body, 2);
      },
    };
  },
};
