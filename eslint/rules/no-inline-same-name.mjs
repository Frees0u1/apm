// A case-blind name comparison has one helper: sameName in shared/helpers.mjs. Reported: `a.toLowerCase() === b.toLowerCase()`
// (also `!==`, `==`, `!=`, and `?.toLowerCase()`) where both sides end in a `toLowerCase()` call with no argument. A
// comparison with one lowered side (`s.trim().toLowerCase() === cmd`) passes.
const MESSAGE = "Inline case-blind compare: use sameName(a, b) from shared/helpers.mjs instead of a.toLowerCase() === b.toLowerCase().";

// Whether the node is `<expr>.toLowerCase()` (or `<expr>?.toLowerCase()`) with no argument.
const isLowered = (n) => {
  const call = n?.type === "ChainExpression" ? n.expression : n;
  if (call?.type !== "CallExpression" || call.arguments.length !== 0) return false;
  const c = call.callee;
  return c.type === "MemberExpression" && !c.computed && c.property.name === "toLowerCase";
};

export default {
  meta: { type: "suggestion", schema: [], messages: { inline: MESSAGE } },
  create: (context) => ({
    BinaryExpression: (node) => {
      if (["===", "!==", "==", "!="].includes(node.operator) && isLowered(node.left) && isLowered(node.right)) context.report({ node, messageId: "inline" });
    },
  }),
};
