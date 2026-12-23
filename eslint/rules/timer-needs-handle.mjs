// setInterval runs until something clears it. A call whose handle is thrown away can never be cleared, so the timer
// (and everything its callback holds) lives until the process ends. Keep the handle and clear it on stop / dispose.
const MESSAGE = "setInterval without a handle: keep the return value and call clearInterval on stop or dispose.";

const isSetInterval = (c) =>
  (c.type === "Identifier" && c.name === "setInterval") ||
  (c.type === "MemberExpression" && !c.computed && c.property.type === "Identifier" && c.property.name === "setInterval");

export default {
  meta: { type: "problem", schema: [], messages: { timer: MESSAGE } },
  create: (context) => ({
    "ExpressionStatement > CallExpression": (node) => {
      if (isSetInterval(node.callee)) context.report({ node, messageId: "timer" });
    },
  }),
};
