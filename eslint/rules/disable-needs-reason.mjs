// A disable directive says why: the rule names are followed by ` -- <reason>`.
// ESLint applies a bare directive only in a block comment; a line comment needs the -line or -next-line form.
// Prose that merely starts with the word in a line comment is not a directive and is ignored.
const BLOCK_DIRECTIVE = /^eslint-disable(-line|-next-line)?(\s|$)/;
const LINE_DIRECTIVE = /^eslint-disable-(line|next-line)(\s|$)/;
// ESLint splits the reason off at two or more dashes between spaces.
const REASON = /\s-{2,}\s+\S/;

// Whether a comment (an ESLint AST comment node) is a disable directive ESLint would apply.
export function isDisableDirective(comment) {
  if (comment.type === "Shebang") return false;
  const text = comment.value.trim();
  return (comment.type === "Block" ? BLOCK_DIRECTIVE : LINE_DIRECTIVE).test(text);
}

export function needsReason(comment) {
  return isDisableDirective(comment) && !REASON.test(comment.value.trim());
}

export default {
  meta: {
    type: "problem",
    schema: [],
    messages: { needsReason: "An eslint-disable directive needs a reason: add ` -- <why>` after the rule names." },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          if (needsReason(comment)) context.report({ messageId: "needsReason", loc: comment.loc });
        }
      },
    };
  },
};
