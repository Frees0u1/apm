// An `eslint-disable` directive says why: `// eslint-disable-next-line rule -- reason`.
// Prose that only mentions the word does not start with it and is ignored.
export const DIRECTIVE = /^eslint-disable(-line|-next-line)?(\s|$)/;
export const REASON = /\s--\s+\S/;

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
          if (comment.type === "Shebang") continue;
          const text = comment.value.trim();
          if (DIRECTIVE.test(text) && !REASON.test(text)) context.report({ messageId: "needsReason", loc: comment.loc });
        }
      },
    };
  },
};
