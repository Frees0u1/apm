// Waits until a page stops moving. `sample()` returns a plain object (entry name -> reading). It is called every
// `intervalMs`. The wait ends after `quietSamples` equal readings in a row. After `timeoutMs` it throws an error that
// names the entries that changed between the last two readings.
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function changedEntries(a, b) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
}

export async function waitForSettled(sample, { intervalMs = 150, quietSamples = 3, timeoutMs = 8000, sleep = sleepMs } = {}) {
  const attempts = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  let previous = await sample();
  let quiet = 1;
  let changed = [];
  for (let n = 0; n < attempts; n++) {
    if (quiet >= quietSamples) return;
    await sleep(intervalMs);
    const next = await sample();
    changed = changedEntries(previous, next);
    quiet = changed.length ? 1 : quiet + 1;
    previous = next;
  }
  if (quiet >= quietSamples) return;
  const names = changed.length ? changed : Object.keys(previous);
  throw new Error(`The page did not settle within ${timeoutMs} ms. Entries that still change: ${names.slice(0, 12).join(", ")}${names.length > 12 ? `, and ${names.length - 12} more` : ""}.`);
}

// Runs in the page. One reading of every labelled element: its rounded box and its opacity (multiplied through the
// parents), and the number of nodes under #root. A robot's bob moves only the drawing inside a fixed box, so it does not
// change the reading. A mark that appears after a crate settles changes the node count.
/* global document, getComputedStyle */
export function readPage() {
  const reading = {};
  document.querySelectorAll("[aria-label]").forEach((el, i) => {
    const r = el.getBoundingClientRect();
    let opacity = 1;
    for (let n = el; n; n = n.parentElement) opacity *= Number(getComputedStyle(n).opacity);
    reading[`${el.getAttribute("aria-label")}#${i}`] = [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height), Math.round(opacity * 100)];
  });
  reading["nodes under #root"] = document.querySelectorAll("#root *").length;
  return reading;
}
