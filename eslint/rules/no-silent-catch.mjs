// A catch with no statement (comment-only included, which `no-empty` allows) hides a failure. Handle or rethrow the
// error, or say why it is ignored with `ignore("why", e)` from shared/ignore.mjs. Existing sites sit in
// eslint-suppressions.json, a ratchet that only goes down. This is a rule of its own, not a `no-restricted-syntax`
// selector: bulk suppressions count per file and rule ID, so a shared ID would let a recorded catch absorb a new
// console.log or import.meta violation.
const MESSAGE =
  'Empty catch: fix the root cause (handle or rethrow the error), or call ignore("why", e) from shared/ignore.mjs.';

export default {
  meta: { type: "problem", schema: [], messages: { silentCatch: MESSAGE } },
  create: (context) => ({
    "CatchClause > BlockStatement[body.length=0]": (node) => context.report({ node, messageId: "silentCatch" }),
    // `.catch(() => {})`: the promise form of the same hole.
    'CallExpression[callee.type="MemberExpression"][callee.property.name="catch"][arguments.length=1] > :matches(ArrowFunctionExpression, FunctionExpression)[body.type="BlockStatement"][body.body.length=0]':
      (node) => context.report({ node, messageId: "silentCatch" }),
  }),
};
