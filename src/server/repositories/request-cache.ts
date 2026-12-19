/**
 * A cache that lasts for one read-only, synchronous piece of work (one report, the dashboard), so
 * data every report builds from (all invoices and their lines, all payments, the derived ledger)
 * is loaded once instead of once per report. The dashboard runs the Profit and Loss report four
 * times (two years, cash and accrual); Revenue by Client reads the ledger twice.
 *
 * Only synchronous work may run in a scope: the Durable Object runs nothing else in between, so
 * nothing can change the books while the cache is in use. Async work (an `await`) would let other
 * requests write in the middle, so `withRequestCache` closes the scope as soon as `run` returns,
 * and anything after an `await` loads fresh data.
 */
let scope: { db: object; values: Map<string, unknown> } | null = null;

/** Runs `run` with a cache for `db`. Nested calls share the outer scope. */
export function withRequestCache<T>(db: object, run: () => T): T {
  if (scope) return run();
  scope = { db, values: new Map() };
  try {
    return run();
  } finally {
    scope = null;
  }
}

/** `load()`, or its result from earlier in the same scope. Outside a scope, always `load()`. */
export function requestCached<T>(db: object, key: string, load: () => T): T {
  if (!scope || scope.db !== db) return load();
  if (scope.values.has(key)) return scope.values.get(key) as T;
  const value = load();
  scope.values.set(key, value);
  return value;
}

/**
 * `load()` memoized on the identity of `inputs` (arrays a report already holds): the same arrays
 * give the same result, without holding on to anything once they are gone.
 */
export function memoOn<K extends object, T>(cache: WeakMap<K, T>, key: K, load: () => T): T {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const value = load();
  cache.set(key, value);
  return value;
}
