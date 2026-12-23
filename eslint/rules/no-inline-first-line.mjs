// The first line of a text or error has one helper: firstLine in shared/helpers.mjs (it trims, so a leading blank line
// does not give ""). Reported: `<expr>.split("\n")[0]` and `<expr>.split("\n").at(0)`, a split with the one argument "\n", /\n/ or /\r?\n/.
// `split("\n", 1)[0]` (a marker line where a blank first line must not match) is not reported.
const MESSAGE = 'Inline first line: use firstLine(value) from shared/helpers.mjs instead of .split("\\n")[0].';

// The separator: the string "\n", or a regex /\n/ or /\r?\n/ without flags.
const isNewline = (a) => a.type === "Literal" && (a.value === "\n" || (a.regex?.flags === "" && (a.regex.pattern === "\\n" || a.regex.pattern === "\\r?\\n")));
const isNewlineSplit = (n) =>
  n?.type === "CallExpression" &&
  n.callee.type === "MemberExpression" &&
  !n.callee.computed &&
  n.callee.property.name === "split" &&
  n.arguments.length === 1 &&
  isNewline(n.arguments[0]);
const isZero = (n) => n?.type === "Literal" && n.value === 0;

export default {
  meta: { type: "suggestion", schema: [], messages: { inline: MESSAGE } },
  create: (context) => ({
    MemberExpression: (node) => {
      if (node.computed && isZero(node.property) && isNewlineSplit(node.object)) context.report({ node, messageId: "inline" });
    },
    CallExpression: (node) => {
      const c = node.callee;
      if (c.type === "MemberExpression" && !c.computed && c.property.name === "at" && node.arguments.length === 1 && isZero(node.arguments[0]) && isNewlineSplit(c.object)) {
        context.report({ node, messageId: "inline" });
      }
    },
  }),
};
