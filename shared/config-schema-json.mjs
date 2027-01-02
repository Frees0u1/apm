// JSON Schema (draft 2020-12) emitter for shared/config-schema.mjs; workflow/spec/config.schema.json is generated from it.

const lowerBound = (n) => (n.exclusiveMin ? { exclusiveMinimum: n.min } : { minimum: n.min });
const numberSchema = (n) => ({ type: n.t, ...(n.min !== undefined ? lowerBound(n) : {}), ...(n.max !== undefined ? { maximum: n.max } : {}) });
const propertyNames = (n) => {
  if (n.keys) return { propertyNames: { enum: n.keys } };
  return n.keyPattern ? { propertyNames: { pattern: n.keyPattern } } : {};
};

export function schemaToJsonSchema(n, top, { noControlPattern }) {
  const recurse = (child) => schemaToJsonSchema(child, false, { noControlPattern });
  const builders = {
    any: () => ({}),
    null: () => ({ type: "null" }),
    string: (node) => {
      const pattern = node.pattern ?? (node.noControl ? noControlPattern : undefined);
      return { type: "string", ...(node.min ? { minLength: node.min } : {}), ...(node.max !== undefined ? { maxLength: node.max } : {}), ...(pattern ? { pattern } : {}) };
    },
    boolean: () => ({ type: "boolean" }),
    integer: numberSchema,
    number: numberSchema,
    enum: (node) => ({ enum: node.values }),
    list: (node) => ({ type: "array", items: recurse(node.items), ...(node.min ? { minItems: node.min } : {}), ...(node.max !== undefined ? { maxItems: node.max } : {}) }),
    object: (node) => ({ type: "object", properties: Object.fromEntries(Object.entries(node.fields).map(([k, f]) => [k, recurse(f)])), ...(node.required ? { required: node.required } : {}) }),
    map: (node) => ({ type: "object", additionalProperties: recurse(node.values), ...propertyNames(node) }),
    union: (node) => ({ anyOf: node.variants.map(recurse) }),
  };
  const meta = {};
  if (n.doc) meta.description = n.doc;
  if (n.default !== undefined) meta.default = n.default;
  const out = builders[n.t]?.(n);
  if (n.scope) out["x-apm-scope"] = n.scope;
  if (n.home) out["x-apm-home"] = n.home;
  const res = { ...out, ...meta };
  return top ? { $schema: "https://json-schema.org/draft/2020-12/schema", $id: "https://github.com/Frees0u1/apm/workflow/spec/config.schema.json", title: "APM configuration (one layer)", ...res } : res;
}
