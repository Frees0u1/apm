// A React effect that starts something which outlives the render (a timer, a listener, a subscription, a fetch with
// an AbortController, a socket) returns a cleanup function. Without one, the work keeps running after unmount or after
// the dependencies change, and its callback sets state on a component that is gone or on stale props.
// Reported: a useEffect / useLayoutEffect callback with a block body that starts one of these and has no `return`
// with a value of its own. A concise arrow body (`useEffect(() => subscribe(x), [x])`) returns its value and passes.
const EFFECT = /^use(Layout)?Effect$/;
const STARTS_CALL = new Set(["setInterval", "setTimeout", "requestAnimationFrame", "addEventListener", "subscribe", "addListener"]);
const STARTS_NEW = new Set(["AbortController", "EventSource", "WebSocket", "ResizeObserver", "IntersectionObserver", "MutationObserver"]);
const MESSAGE = "Effect without cleanup: it starts {{what}}; return a function that stops it (clear, remove, unsubscribe, abort).";
const FUNCTION = new Set(["FunctionExpression", "ArrowFunctionExpression", "FunctionDeclaration"]);

const nameOf = (c) =>
  c.type === "Identifier" ? c.name : c.type === "MemberExpression" && !c.computed && c.property.type === "Identifier" ? c.property.name : null;

// Walks the callback body. `own` is false once inside a nested function, whose returns are not the effect's.
function scan(node, found, own) {
  if (!node || typeof node.type !== "string") return;
  if (own && node.type === "ReturnStatement" && node.argument) found.returns = true;
  if (!found.what && node.type === "CallExpression" && STARTS_CALL.has(nameOf(node.callee))) found.what = { node, what: nameOf(node.callee) };
  if (!found.what && node.type === "NewExpression" && STARTS_NEW.has(nameOf(node.callee))) found.what = { node, what: `a ${nameOf(node.callee)}` };
  const inner = own && !FUNCTION.has(node.type);
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    for (const k of Array.isArray(value) ? value : [value]) if (k && typeof k === "object") scan(k, found, inner);
  }
}

export default {
  meta: { type: "problem", schema: [], messages: { cleanup: MESSAGE } },
  create: (context) => ({
    CallExpression: (node) => {
      if (!EFFECT.test(nameOf(node.callee) ?? "")) return;
      const fn = node.arguments[0];
      if (!fn || !FUNCTION.has(fn.type) || fn.body.type !== "BlockStatement") return;
      const found = { returns: false, what: null };
      for (const s of fn.body.body) scan(s, found, true);
      if (found.what && !found.returns) context.report({ node: found.what.node, messageId: "cleanup", data: { what: found.what.what } });
    },
  }),
};
