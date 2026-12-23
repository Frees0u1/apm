// A Map for a memo cache in a long-lived process: it keeps insertion order and never holds more than `max` entries.
// An insert past the cap evicts the oldest entries first, except an entry that `keep(key, value)` protects (it stays even
// when it is the oldest; the map can pass the cap when every entry is protected). `sweep(pred)` removes the entries that
// match. A `set` of a key that is already there keeps its place.
export class MemoMap extends Map {
  #max;
  #keep;
  constructor(max, { keep = null } = {}) {
    super();
    this.#max = max;
    this.#keep = keep;
  }

  set(key, value) {
    super.set(key, value);
    if (this.size > this.#max) {
      for (const [k, v] of this) {
        if (this.size <= this.#max) break;
        if (k === key || this.#keep?.(k, v)) continue;
        super.delete(k);
      }
    }
    return this;
  }

  // Removes every entry for which pred(key, value) is true; returns how many went.
  sweep(pred) {
    let n = 0;
    for (const [k, v] of [...this]) {
      if (pred(k, v) && super.delete(k)) n += 1;
    }
    return n;
  }
}
