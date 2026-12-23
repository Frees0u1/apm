// A short commit SHA has one helper: shortSha in shared/helpers.mjs. Reported: `.slice(0, 7)` and `.slice(0, 12)` on a name
// or member whose last name looks like a commit id (sha, head, oid, commit, revision), also inside `String(...)`, `x ?? ""`,
// `x || ""` and `x?.`. A hash digest (`.digest("hex").slice(0, 12)`), a run id or an array slice has another name and passes.
const MESSAGE = "Inline short SHA: use shortSha(sha, length) from shared/helpers.mjs instead of .slice(0, 7) or .slice(0, 12).";
const SHA_NAME = /sha|head|oid|commit|revision/i;

const lastName = (n) => {
  if (!n) return "";
  switch (n.type) {
    case "Identifier":
      return n.name;
    case "MemberExpression":
      return n.computed ? "" : lastName(n.property);
    case "ChainExpression":
    case "TSNonNullExpression":
      return lastName(n.expression);
    case "LogicalExpression":
      return lastName(n.left);
    case "CallExpression":
      return n.callee.type === "Identifier" && n.callee.name === "String" ? lastName(n.arguments[0]) : "";
    default:
      return "";
  }
};

export default {
  meta: { type: "suggestion", schema: [], messages: { inline: MESSAGE } },
  create: (context) => ({
    CallExpression: (node) => {
      const c = node.callee;
      if (c.type !== "MemberExpression" || c.computed || c.property.name !== "slice" || node.arguments.length !== 2) return;
      const [from, to] = node.arguments;
      if (from.value === 0 && (to.value === 7 || to.value === 12) && SHA_NAME.test(lastName(c.object))) context.report({ node, messageId: "inline" });
    },
  }),
};
