// Shared files in workflow/ and bin/ must be written atomically through atomicWrite()
// (workflow/lib/atomic-write.mjs) so crashes or concurrent readers never observe truncated files.
const MESSAGE =
  "Direct writeFileSync is forbidden here: use atomicWrite(file, text, { mode, dirMode }) from workflow/lib/atomic-write.mjs.";

export default {
  meta: { type: "problem", schema: [], messages: { directWrite: MESSAGE } },
  create(context) {
    const aliases = new Set(["writeFileSync"]);
    return {
      ImportDeclaration(node) {
        if (node.source.value !== "node:fs" && node.source.value !== "fs") return;
        for (const s of node.specifiers) {
          if (s.type === "ImportSpecifier" && s.imported.type === "Identifier" && s.imported.name === "writeFileSync") {
            aliases.add(s.local.name);
          }
        }
      },
      CallExpression(node) {
        const c = node.callee;
        if (c.type === "Identifier" && aliases.has(c.name)) {
          context.report({ node, messageId: "directWrite" });
          return;
        }
        if (
          c.type === "MemberExpression" &&
          ((!c.computed && c.property.type === "Identifier" && c.property.name === "writeFileSync") ||
            (c.computed && c.property.type === "Literal" && c.property.value === "writeFileSync"))
        ) {
          context.report({ node, messageId: "directWrite" });
        }
      },
    };
  },
};
