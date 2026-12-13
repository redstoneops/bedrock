# Checkpoint journal

Export synchronous `read(file)`, `put(file, key, value)` and `remove(file, key)`.
Callers are serial. The parent directory exists. Keys are nonempty strings.
Values may be any JSON value, including null.

* Each committed UTF-8 line is a JSON object with `op: "put"`, `key` and
  `value`, or `op: "remove"` and `key`. A line commits only at a newline byte
  (LF). Accept CRLF. Ignore extra fields.
* `read` returns a fresh Map of the latest live values, or an empty Map if the
  file is missing. Applying a removal to an absent key is fine. Reload the
  contents on every operation. A read never writes.
* Treat bytes after the last newline as an interrupted write, even when they
  form valid JSON. Before appending, drop only that suffix. Preserve the
  committed prefix byte for byte. Append one line ending in LF per mutation.
* Every committed line, including a blank one, must parse and have a valid
  operation, key and required fields. On the first bad committed line, all
  operations throw an error with `code: "BAD_RECORD"` and a one-based `line`.
  Leave the file unchanged. Inputs to put and remove are valid.
