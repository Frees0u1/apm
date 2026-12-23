// Drops stale async results: `begin()` hands out a token, and only the newest token is current until `cancel()` runs.
// Call `cancel()` on unmount so a response that lands later never writes into an unmounted component.
export function createRequestGuard() {
  let latest = 0;
  return {
    begin: () => ++latest,
    isCurrent: (token: number) => token === latest,
    cancel: () => { latest++; },
  };
}
