// The toolbar Refresh of the Stats view (docs/design.md 13.6), free of React so a Node test drives its order.
let force = false;
// True while a refresh runs: the read of each active statistics query asks the server past its 2-minute cache.
export const forcing = (): boolean => force;

export type RefreshSteps = {
  // Every open Stats view takes a new cutoff instant (it re-renders on it).
  bump(): void;
  // Lets that render finish, so the active query is already on its new key.
  tick(): Promise<void>;
  // Reads the active statistics query once. A read that already runs is kept (cancelRefetch: false).
  invalidate(): Promise<unknown>;
};

// Order: force on, bump the cutoff, let the render finish, invalidate, force off. A rolling window then has a new key whose first
// read is the forced one, and the invalidation joins it; invalidating before the render would read the old bounds a second time.
// Last day keeps its key within the day, so the invalidation is its one forced read.
export async function refreshWith(steps: RefreshSteps): Promise<void> {
  force = true;
  try {
    steps.bump();
    await steps.tick();
    await steps.invalidate();
  } finally {
    force = false;
  }
}

// The same force flag for a pull that reads one query again (Last day, or a host with no bounds).
export async function refetchForced(refetch: () => Promise<unknown>): Promise<void> {
  force = true;
  try {
    await refetch();
  } finally {
    force = false;
  }
}
