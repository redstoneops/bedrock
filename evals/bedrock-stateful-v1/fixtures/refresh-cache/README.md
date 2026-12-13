# Refresh cache

Export `createCache(load, now, ttl)` directly. Each returned cache has
`get(key)` and `invalidate(key)`. Keys are strings. Each cache is independent.
The injected `now()` returns a nondecreasing integer clock and `ttl` is positive.

* `get` always returns a Promise. A miss starts `load(key)` before get returns.
  Callers for the same key share a pending load. Different keys can progress
  independently. The load may throw, return a value, or return a Promise.
* Cache every successful value, including false, null and undefined. It is
  fresh while `now() < completionTime + ttl`. Count from resolution, even
  for slow loads. Requests already in flight do not expire.
* Reject with the original error on failure. The next call retries.
* `invalidate(key)` is synchronous. Remove only that key immediately, even
  when it has a pending load. Existing callers still settle with the original
  value or error. A late success or failure cannot overwrite or evict a
  replacement. Use the supplied clock, with no timers required.
