// User-visible text in client/ comes from the catalog (client/i18n/, `t("key")`), not from a literal.
// Reported: JSX text with a letter; a string or template literal with a letter in a JSX child expression
// (`<p>{c ? "Saved" : "Failed"}</p>`), as the value of a JSX prop or object property with a UI-text name (`title`,
// `label`, `placeholder`, `a11y`, ...), or as the default of a parameter with such a name; and a string or template
// literal of two or more words that a function returns (a `return` or an arrow body). Each is read inside a branch of a
// conditional or a logical expression, and inside a `${…}` part of a template.
// A `${…}` part counts as a word when whitespace or punctuation, and not a letter, sets it apart (`${who} recommends`,
// `Approved #${n}`), but not when it is glued to a letter (`${m}m`, `d:${id}`).
// Not reported: a `t("key")` call, an import or export source, an object key, an operand of a comparison or a `case`,
// and a TS literal type, because the rule reads a literal only where it is written as the value of one of these places.
// Not text: SVG or HTML markup, a hex colour and SVG path data.
// A text that has a reason to stay a literal keeps it with `// eslint-disable-line apm/no-ui-literal -- <reason>`.
const NAMES = new Set([
  "title", "label", "placeholder", "accessibilityLabel", "hint", "text", "message", "summary", "detail", "description",
  "body", "subtitle", "caption", "confirmLabel", "cancelLabel", "emptyText", "tooltip",
  "a11y", "what", "retryLabel", "refText", "action",
]);

const MESSAGE =
  "User-visible literal {{text}}: use t(\"key\") from client/i18n/, or add `// eslint-disable-line apm/no-ui-literal -- <reason>`.";

const LETTER = /\p{L}/u;
// Stands for a `${…}` part inside the text of a template (a private-use character, never a letter).
const PART = "\uE000";
const SEEN = new RegExp(PART, "g");

// A word has a letter; a `${…}` part set apart from the letters is a word too, but a text with no letter has no word.
function words(text) {
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  const lettered = tokens.filter((t) => LETTER.test(t)).length;
  const parts = tokens.filter((t) => !LETTER.test(t) && t.replace(/[^\p{L}\uE000]/gu, "") === PART).length;
  return lettered ? lettered + parts : 0;
}

// Not text for a reader: SVG or HTML markup, a hex colour, and SVG path data (letters that are all path commands).
function isNotText(text) {
  const t = text.trim();
  if (t.startsWith("<") || /^#[0-9a-f]{3,8}$/i.test(t)) return true;
  // Path data has numbers or parts; a lone `M` or `S` (a size label) is text.
  if (!/[\d\uE000]/.test(t)) return false;
  const letters = t.replace(SEEN, "").split(/[^\p{L}]+/u).filter(Boolean);
  return letters.length > 0 && letters.every((l) => /^[MLHVCSQTAZ]$/i.test(l));
}

// The text of a string or template literal; each `${…}` part of a template is PART.
function textOf(node) {
  if (node?.type === "Literal" && typeof node.value === "string") return node.value;
  if (node?.type === "TemplateLiteral") return node.quasis.map((q) => q.value.cooked ?? q.value.raw).join(PART);
  return null;
}

// Every literal a value can be: itself, a branch of a conditional or a logical expression, or inside a template part.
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
      if (node?.type === "TemplateLiteral") for (const e of node.expressions) literals(e, out);
  }
  return out;
}

export default {
  meta: { type: "suggestion", schema: [], messages: { literal: MESSAGE } },
  create: (context) => {
    const report = (node, text) =>
      context.report({ node, messageId: "literal", data: { text: JSON.stringify(text.trim().replace(/\s+/g, " ").replace(SEEN, "${…}")) } });
    const check = (value, minWords) => {
      for (const node of literals(value, [])) {
        const text = textOf(node);
        if (words(text) >= minWords && !isNotText(text)) report(node, text);
      }
    };
    return {
      JSXText: (node) => {
        if (LETTER.test(node.value)) report(node, node.value);
      },
      JSXExpressionContainer: (node) => {
        if (node.parent.type === "JSXElement" || node.parent.type === "JSXFragment") check(node.expression, 1);
      },
      Property: (node) => {
        if (node.computed || node.kind !== "init") return;
        const name = node.key.type === "Identifier" ? node.key.name : node.key.value;
        if (NAMES.has(name)) check(node.value, 1);
      },
      AssignmentPattern: (node) => {
        if (node.left.type === "Identifier" && NAMES.has(node.left.name)) check(node.right, 1);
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
