// A branch keyed by a literal provider name belongs in the provider's adapter. Outside workflow/lib/providers/, read
// the fact through providerFor(id). Reported: a comparison with a provider-id literal, `case "<id>":`, computed member
// access with a literal, .includes/.has/.indexOf("<id>"), and an object literal with two or more provider-id keys.
// Existing sites sit in eslint-suppressions.json, a ratchet that only goes down.
import { PROVIDER_IDS } from "../../workflow/lib/providers/index.mjs";

const IDS = new Set(PROVIDER_IDS);
const MESSAGE =
  "Branch on a provider name: add the fact to the provider's adapter in workflow/lib/providers/ and read it through providerFor(id).";
const COMPARE = new Set(["===", "!==", "==", "!="]);
const LOOKUPS = new Set(["includes", "has", "indexOf"]);

const isId = (n) =>
  n?.type === "Literal" && typeof n.value === "string" && IDS.has(n.value) ||
  (n?.type === "TemplateLiteral" && n.expressions.length === 0 && IDS.has(n.quasis[0].value.cooked));
const keyName = (p) => {
  if (p.type !== "Property") return null;
  if (!p.computed && p.key.type === "Identifier") return p.key.name;
  return p.key.type === "Literal" ? String(p.key.value) : null;
};

export default {
  meta: { type: "problem", schema: [], messages: { providerBranch: MESSAGE } },
  create: (context) => {
    const report = (node) => context.report({ node, messageId: "providerBranch" });
    return {
      BinaryExpression: (node) => {
        if (COMPARE.has(node.operator) && (isId(node.left) || isId(node.right))) report(node);
      },
      SwitchCase: (node) => {
        if (isId(node.test)) report(node);
      },
      MemberExpression: (node) => {
        if (node.computed && isId(node.property)) report(node);
      },
      CallExpression: (node) => {
        const c = node.callee;
        if (c.type !== "MemberExpression" || c.computed || c.property.type !== "Identifier") return;
        if (LOOKUPS.has(c.property.name) && isId(node.arguments[0])) report(node);
      },
      ObjectExpression: (node) => {
        if (node.properties.filter((p) => IDS.has(keyName(p))).length >= 2) report(node);
      },
    };
  },
};
