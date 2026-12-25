// Whether a run may make another model request. What requests cost is in `providers`.

/**
 * Keeps a run within its limit. A request may start while money is left, so the last one can go over.
 * When several are under way, a new one waits unless all of them together fit.
 */
export function createBudget(limit, report) {
  let spent = 0;
  let reserved = 0;
  const active = new Set();
  let wake = [];
  const tell = (limited) => report({ spent: Math.ceil(spent), limited });
  return {
    /** Returns a function to call once with the real cost, or null when the limit is reached. */
    async reserve(most) {
      while (active.size && spent + reserved + most > limit)
        await new Promise((resolve) => wake.push(resolve));
      if (spent >= limit) {
        tell(true);
        return null;
      }
      const settle = (cost) => {
        if (!active.delete(settle)) return;
        reserved -= most;
        spent += cost;
        if (cost) tell(false);
        wake.forEach((resolve) => resolve());
        wake = [];
      };
      reserved += most;
      active.add(settle);
      return settle;
    },
  };
}
