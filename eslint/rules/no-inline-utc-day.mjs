// A UTC calendar day has one helper: utcDay in shared/helpers.mjs. Reported: `<expr>.toISOString().slice(0, 10)`.
const MESSAGE = "Inline UTC day: use utcDay(time) from shared/helpers.mjs instead of .toISOString().slice(0, 10).";

const isIsoString = (n) =>
  n?.type === "CallExpression" && n.callee.type === "MemberExpression" && !n.callee.computed && n.callee.property.name === "toISOString";

export default {
  meta: { type: "suggestion", schema: [], messages: { inline: MESSAGE } },
  create: (context) => ({
    CallExpression: (node) => {
      const c = node.callee;
      if (c.type !== "MemberExpression" || c.computed || c.property.name !== "slice") return;
      const [from, to] = node.arguments;
      if (node.arguments.length === 2 && from.value === 0 && to.value === 10 && isIsoString(c.object)) context.report({ node, messageId: "inline" });
    },
  }),
};
