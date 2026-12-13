# Durable job leases

Export `openQueue(file)` directly. It returns an object with three synchronous
methods. Times are integer ticks supplied by the caller in nondecreasing order.
IDs and worker names are nonempty strings. Priorities are integers.

* `enqueue(id, priority)` returns true for a new job. Ever-seen job IDs are
  unique in this queue, even after completion. A duplicate returns false and
  leaves the existing job unchanged.
* `claim(worker, now, ttl)` returns null if no job is available. Otherwise
  return exactly `{ id, worker, token }`. Each job's first token is 1 and
  every subsequent claim on it increments its token by 1. Positive `ttl`
  makes the job unavailable until `now + ttl`. At that tick it is available.
* Choose the highest priority, then the earliest original enqueue, including
  expired leases. A completed job is never available again.
* `finish(receipt, now)` returns true and completes the job only if all three
  receipt fields match its current, unexpired lease. Repeating the finish,
  using an unknown ID or presenting stale fields returns false without changes.
* A missing file starts empty. Use that file for durable state, with any
  internal format. Calls are serial but may alternate between independently
  opened handles. Every operation must see prior writes and a restart must
  preserve pending jobs, leases and completed IDs. The parent directory exists.
