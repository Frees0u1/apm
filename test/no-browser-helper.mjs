import { providerFor } from "../workflow/lib/providers/index.mjs";

// No built-in provider lacks a browser (codex runs one outside its sandbox after the broker approves). A test of the
// browser routing makes one provider `browser: "none"` for its own run and restores it after.
export function withoutBrowser(t, id = "codex") {
  const caps = providerFor(id).capabilities;
  const was = caps.browser;
  caps.browser = "none";
  t.after(() => { caps.browser = was; });
}
