// Text fields in the board stay uncontrolled. Inside a sheet (a host Modal) a controlled `value` arrives a render late
// and overwrites newer typing: IME composition disappears and the caret jumps. Use `defaultValue` and
// remount with a new `key` to reset a field.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..");
const files = [
  "index.client.tsx",
  ...readdirSync(join(root, "client"), { recursive: true }).filter((f) => f.endsWith(".tsx")).map((f) => join("client", f)),
];

// The props of the tag starting at `start`: up to its closing `>` or `/>`, skipping any inside `{…}`, quotes or comments.
function tagProps(src, start) {
  let depth = 0;
  let quote = null;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (quote) { if (ch === quote && src[i - 1] !== "\\") quote = null; continue; }
    if (depth > 0 && src.startsWith("//", i)) { i = src.indexOf("\n", i); if (i === -1) return null; continue; }
    if (depth > 0 && src.startsWith("/*", i)) { i = src.indexOf("*/", i) + 1; if (i === 0) return null; continue; }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth++;
    else if (ch === "}") depth--;
    else if (ch === ">" && depth === 0) return src.slice(start, i);
  }
  return null;
}

test("the Issue history field submits on Enter and asks for a numeric keyboard", () => {
  // Type 212 in the footer's Issue history field and press Enter on a hardware keyboard: the field's submit
  // event opens the brief of issue 212, so Enter works like tapping Open. keyboardType numeric asks a phone for
  // its numeric keyboard for this numeric-only field. The checks read the props the footer passes and the
  // props SettingInput forwards to the host TextInput.
  const src = readFileSync(join(root, "client/AgentsLine.tsx"), "utf8");
  const labelAt = src.indexOf('label={t("agents.history.inputA11y")}');
  assert.notEqual(labelAt, -1, "Issue history field is missing from the footer");
  const tagAt = src.lastIndexOf("<SettingInput", labelAt);
  const props = tagProps(src, tagAt + "<SettingInput".length);
  assert.notEqual(props, null, "unterminated Issue history SettingInput tag");
  assert.match(props, /keyboardType="numeric"/, "Issue history field must ask for a numeric keyboard");
  assert.match(props, /onSubmitEditing=\{/, "Issue history field must submit its draft on Enter");
  const kit = readFileSync(join(root, "client/kit.tsx"), "utf8");
  const declAt = kit.indexOf("export function SettingInput");
  assert.notEqual(declAt, -1, "SettingInput is missing");
  const inputAt = kit.indexOf("<TextInput", declAt);
  const inputProps = tagProps(kit, inputAt + "<TextInput".length);
  assert.notEqual(inputProps, null, "unterminated SettingInput TextInput tag");
  assert.match(inputProps, /keyboardType=\{p\.keyboardType\}/, "SettingInput must forward keyboardType");
  assert.match(inputProps, /onSubmitEditing=\{p\.onSubmitEditing\}/, "SettingInput must forward onSubmitEditing");
});

test("no TextInput in the client passes a controlled value", () => {
  let seen = 0;
  for (const file of files) {
    const src = readFileSync(join(root, file), "utf8");
    for (const m of src.matchAll(/<TextInput(?=[\s/>])/g)) {
      const props = tagProps(src, m.index + m[0].length);
      assert.notEqual(props, null, `${file}: unterminated TextInput tag`);
      seen++;
      assert.doesNotMatch(props, /(^|[\s{])value\s*=/, `${file}: TextInput with a controlled value; use defaultValue and a key`);
      assert.doesNotMatch(props, /(^|\s)\{\s*\.\.\./, `${file}: TextInput with spread props, which may carry a value; pass props by name`);
    }
  }
  assert.ok(seen > 0, "found no TextInput to check");
});
