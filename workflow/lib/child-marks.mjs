// The tracker checklist parser, apart from the child filer (children.mjs imports plan.mjs, which imports protocol.mjs):
// the parked-epic rule (parked.mjs) reads the marks without a cycle.
const CHILD_LINE = /^\s*[-*] \[[ xX]\] #(\d+)\b.*<!-- apm:child (\S+) -->/gm;

// The children already filed for a parent, from its tracker checklist: { key: number }.
export const filedChildren = (body) => Object.fromEntries([...String(body || "").matchAll(CHILD_LINE)].map((m) => [m[2], Number(m[1])]));
