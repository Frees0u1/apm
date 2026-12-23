// A short commit SHA has one helper: shortSha in shared/helpers.mjs. Reported: `.slice(0, 7)` and `.slice(0, 12)` on a name
// or member whose last name has a whole singular word sha, head, oid, commit or revision in it (headSha, pr.headRefOid,
// commit_sha). Words come from camelCase and snake_case, so `commits`, `headers`, `repoId`, `shared` and `sha256` do not
// match. Looked through: `String(...)`, `x ?? ""`, `x || ""`, `x && y`, `x?.`, `x!` and `x as T`. A hash digest
// (`.digest("hex").slice(0, 12)`), a run id or an array slice has another name and passes.
const MESSAGE = "Inline short SHA: use shortSha(sha, length) from shared/helpers.mjs instead of .slice(0, 7) or .slice(0, 12).";
const SHA_WORD = /^(?:sha|head|oid|commit|revision)$/;

const words = (name) =>
  name
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_\W]+/);

// Whether the last name in the expression, or in a branch a value can come from, looks like a commit id.
const looksLikeSha = (n) => {
  if (!n) return false;
  switch (n.type) {
    case "Identifier":
      return words(n.name).some((w) => SHA_WORD.test(w));
    case "MemberExpression":
      return !n.computed && looksLikeSha(n.property);
    case "ChainExpression":
    case "TSNonNullExpression":
    case "TSAsExpression":
      return looksLikeSha(n.expression);
    case "LogicalExpression":
      return n.operator === "&&" ? looksLikeSha(n.right) : looksLikeSha(n.left) || looksLikeSha(n.right);
    case "CallExpression":
      return n.callee.type === "Identifier" && n.callee.name === "String" && looksLikeSha(n.arguments[0]);
    default:
      return false;
  }
};

export default {
  meta: { type: "suggestion", schema: [], messages: { inline: MESSAGE } },
  create: (context) => ({
    CallExpression: (node) => {
      const c = node.callee;
      if (c.type !== "MemberExpression" || c.computed || c.property.name !== "slice" || node.arguments.length !== 2) return;
      const [from, to] = node.arguments;
      if (from.value === 0 && (to.value === 7 || to.value === 12) && looksLikeSha(c.object)) context.report({ node, messageId: "inline" });
    },
  }),
};
