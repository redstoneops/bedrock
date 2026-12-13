# Activity feed

Export the async function `readFeed(fetchPage, take)` directly.

* `take` is a nonnegative integer. Reject other values with `RangeError` before
  fetching. Return an empty array for zero without making any calls.
* Await `fetchPage(null)` first. Each page has `items` (an array of objects with
  string IDs in `id`) and `next`. Only a null cursor ends pagination. An empty
  string is a valid cursor, and an empty page can still have a next page.
* Return at most `take` items in encounter order, keeping the first object per ID.
  Stop as soon as the limit is filled. Never mutate a page or its items.
* If more items are needed and the next cursor has already been fetched,
  reject with an error whose `code` is `CURSOR_LOOP` before fetching it again.
  Propagate any fetch failure unchanged.
