# Upload queue

`require('./pool.cjs')` returns `mapLimit(items, limit, fn)`, an async function.
The caller passes a dense array, a concurrency cap and a callback.
Reject with `RangeError` before starting any work unless the cap is a positive integer.
An empty input with a valid cap resolves to an empty array.

Invoke `fn(item, index)` exactly once per item in ascending index order on success,
without modifying the array. It may be synchronous or return a promise.
Run up to the cap concurrently. Fill available slots as soon as possible, including
when one early upload is still pending. Resolve with values in input order.

If an upload throws or rejects, reject with the original error without waiting
for pending uploads. Stop scheduling new jobs once the failure is observed.
Uploads already in flight may finish normally.
